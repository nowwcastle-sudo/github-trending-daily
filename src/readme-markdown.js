const CONTROL = /[\u0000-\u001f\u007f]/;
const BLOB_SHA = /^[a-f0-9]{40}$/i;
const ALLOWLISTED_IMAGE_HOSTS = new Set([
  "raw.githubusercontent.com",
  "avatars.githubusercontent.com",
]);

export function escapeText(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

export function encodeReadmePath(path) {
  const raw = String(path || "").trim();
  if (!raw || CONTROL.test(raw) || raw.includes("\\") || raw.startsWith("/")) return "";
  const segments = raw.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) return "";
  return segments.map(encodeURIComponent).join("/");
}

function repositorySource(source) {
  if (!source) return null;
  if (BLOB_SHA.test(source.blobSha) && BLOB_SHA.test(source.commitSha)) {
    try {
      const url = new URL(source.repositoryUrl);
      const parts = url.pathname.split("/").filter(Boolean);
      if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password || parts.length !== 2) return null;
      const repository = parts.map(encodeURIComponent).join("/");
      return {
        blobBase: `https://github.com/${repository}/blob/${source.commitSha}`,
        rawBase: `https://raw.githubusercontent.com/${repository}/${source.commitSha}`,
      };
    } catch {
      return null;
    }
  }
  if (typeof source.repoBaseUrl === "string" && typeof source.rawBaseUrl === "string" && !("blobSha" in source) && !("commitSha" in source)) {
    try {
      const blob = new URL(source.repoBaseUrl);
      const raw = new URL(source.rawBaseUrl);
      if (blob.protocol !== "https:" || blob.hostname !== "github.com" || blob.username || blob.password) return null;
      if (raw.protocol !== "https:" || raw.hostname !== "raw.githubusercontent.com" || raw.username || raw.password) return null;
      return {
        blobBase: blob.href.replace(/\/+$/, ""),
        rawBase: raw.href.replace(/\/+$/, ""),
      };
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveUrl(rawUrl, baseOrSource, preferRaw = false) {
  const raw = String(rawUrl || "").trim();
  if (!raw || CONTROL.test(raw) || raw.startsWith("//") || raw.includes("\\")) return null;
  if (/^https?:/i.test(raw)) {
    try {
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
      return { href: url.href, external: true };
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("/") || raw.startsWith("#")) return null;
  const [pathAndQuery, fragment = ""] = raw.split("#", 2);
  const [path, query = ""] = pathAndQuery.split("?", 2);
  const encodedPath = encodeReadmePath(path);
  if (!encodedPath) return null;
  const encodedQuery = query ? `?${encodeURI(query)}` : "";
  const encodedFragment = fragment ? `#${encodeURI(fragment)}` : "";
  if (typeof baseOrSource === "string") {
    try {
      const base = new URL(baseOrSource);
      if (!/^https?:$/.test(base.protocol) || base.username || base.password) return null;
      const resolved = new URL(`${encodedPath}${encodedQuery}${encodedFragment}`, base);
      return { href: resolved.href, external: false };
    } catch {
      return null;
    }
  }
  const bases = repositorySource(baseOrSource);
  if (!bases) return null;
  return {
    href: `${preferRaw ? bases.rawBase : bases.blobBase}/${encodedPath}${encodedQuery}${encodedFragment}`,
    external: false,
  };
}

function isAllowlistedImageUrl(href) {
  try {
    const url = new URL(href);
    return url.protocol === "https:" && ALLOWLISTED_IMAGE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function formatExternalImageLabel(host, options) {
  const translator = typeof options?.t === "function"
    ? options.t
    : typeof globalThis.pageI18n?.t === "function"
      ? globalThis.pageI18n.t.bind(globalThis.pageI18n)
      : null;
  if (translator) {
    const translated = translator("readme.loadExternalImage", { host });
    if (typeof translated === "string" && translated && translated !== "readme.loadExternalImage") {
      return translated;
    }
  }
  return `Open external image (${host}) ↗`;
}

function emphasize(value) {
  return value
    .replace(/(\*\*|__)(.+?)\1/g, "<strong>$2</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/(^|[^_])_([^_\n]+)_/g, "$1<em>$2</em>");
}

function findInlineCodeEnd(text, openIndex) {
  for (let i = openIndex + 1; i < text.length; i += 1) {
    if (text[i] === "\n") return -1;
    if (text[i] === "`") return i;
  }
  return -1;
}

function parseLinkOrImage(text, start) {
  const isImage = text[start] === "!";
  if (isImage && text[start + 1] !== "[") return null;
  const labelStart = isImage ? start + 2 : start + 1;
  let depth = 1;
  let i = labelStart;
  let labelEnd = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const codeEnd = findInlineCodeEnd(text, i);
      if (codeEnd !== -1) {
        i = codeEnd + 1;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        labelEnd = i;
        break;
      }
    }
    i += 1;
  }
  if (labelEnd === -1 || text[labelEnd + 1] !== "(") return null;

  let parenDepth = 1;
  let k = labelEnd + 2;
  let closeParen = -1;
  while (k < text.length) {
    const ch = text[k];
    if (ch === "\\" && k + 1 < text.length) {
      k += 2;
      continue;
    }
    if (ch === "\n") return null;
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        closeParen = k;
        break;
      }
    }
    k += 1;
  }
  if (closeParen === -1) return null;

  const inner = text.slice(labelEnd + 2, closeParen).trim();
  if (!inner) return null;
  let rawUrl = "";
  if (inner.startsWith("<")) {
    const endAngle = inner.indexOf(">");
    if (endAngle <= 1) return null;
    rawUrl = inner.slice(1, endAngle).trim();
  } else {
    let urlDepth = 0;
    let urlEnd = inner.length;
    for (let u = 0; u < inner.length; u += 1) {
      const ch = inner[u];
      if (ch === "(") urlDepth += 1;
      else if (ch === ")") {
        if (urlDepth === 0) {
          urlEnd = u;
          break;
        }
        urlDepth -= 1;
      } else if (/\s/.test(ch) && urlDepth === 0) {
        urlEnd = u;
        break;
      }
    }
    rawUrl = inner.slice(0, urlEnd);
  }
  if (!rawUrl) return null;
  return {
    isImage,
    label: text.slice(labelStart, labelEnd),
    rawUrl,
    end: closeParen + 1,
  };
}

function inline(markdown, options) {
  let html = "";
  let plain = "";
  let i = 0;

  const flushPlain = () => {
    if (!plain) return;
    html += emphasize(escapeText(plain));
    plain = "";
  };

  while (i < markdown.length) {
    if (markdown[i] === "`") {
      const codeEnd = findInlineCodeEnd(markdown, i);
      if (codeEnd !== -1) {
        flushPlain();
        html += `<code>${escapeText(markdown.slice(i + 1, codeEnd))}</code>`;
        i = codeEnd + 1;
        continue;
      }
    }
    if ((markdown[i] === "!" && markdown[i + 1] === "[") || markdown[i] === "[") {
      const parsed = parseLinkOrImage(markdown, i);
      if (parsed) {
        flushPlain();
        const target = resolveUrl(parsed.rawUrl, options, parsed.isImage);
        if (!target) {
          html += parsed.isImage ? emphasize(escapeText(parsed.label)) : inline(parsed.label, options);
        } else if (parsed.isImage) {
          if (isAllowlistedImageUrl(target.href)) {
            html += `<img src="${escapeText(target.href)}" alt="${escapeText(parsed.label)}">`;
          } else {
            const host = new URL(target.href).hostname;
            const buttonLabel = formatExternalImageLabel(host, options);
            html += `<button type="button" class="readme-ext-img" data-ext-img="${escapeText(target.href)}" data-ext-alt="${escapeText(parsed.label)}">${escapeText(buttonLabel)}</button>`;
          }
        } else {
          const external = target.external ? ' target="_blank" rel="noopener noreferrer"' : "";
          html += `<a href="${escapeText(target.href)}"${external}>${inline(parsed.label, options)}</a>`;
        }
        i = parsed.end;
        continue;
      }
    }
    plain += markdown[i];
    i += 1;
  }
  flushPlain();
  return html;
}

function tableCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map(cell => cell.trim());
}

function isTableDivider(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function renderBlocks(markdown, options) {
  const lines = String(markdown).replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const fence = line.match(/^\s*(```+|~~~+)/);
    if (fence) {
      const token = fence[1];
      const code = [];
      index += 1;
      while (index < lines.length && !new RegExp(`^\\s*${token[0]}{${token.length},}\\s*$`).test(lines[index])) {
        code.push(lines[index++]);
      }
      if (index < lines.length) index += 1;
      blocks.push(`<pre><code>${escapeText(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      blocks.push(`<h${level}>${inline(heading[2], options)}</h${level}>`);
      index += 1;
      continue;
    }
    if (line.startsWith(">")) {
      const quote = [];
      while (index < lines.length && lines[index].startsWith(">")) {
        quote.push(lines[index++].replace(/^>\s?/, ""));
      }
      blocks.push(`<blockquote>${renderBlocks(quote.join("\n"), options)}</blockquote>`);
      continue;
    }
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const type = unordered ? "ul" : "ol";
      const expression = unordered ? /^\s*[-*+]\s+(.+)$/ : /^\s*\d+[.)]\s+(.+)$/;
      const items = [];
      while (index < lines.length) {
        const item = lines[index].match(expression);
        if (!item) break;
        items.push(`<li>${inline(item[1], options)}</li>`);
        index += 1;
      }
      blocks.push(`<${type}>${items.join("")}</${type}>`);
      continue;
    }
    if (index + 1 < lines.length && line.includes("|") && isTableDivider(lines[index + 1])) {
      const headers = tableCells(line).map(cell => `<th>${inline(cell, options)}</th>`).join("");
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) {
        rows.push(`<tr>${tableCells(lines[index]).map(cell => `<td>${inline(cell, options)}</td>`).join("")}</tr>`);
        index += 1;
      }
      blocks.push(`<table><thead><tr>${headers}</tr></thead><tbody>${rows.join("")}</tbody></table>`);
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (index < lines.length && lines[index].trim()
      && !/^\s*(```+|~~~+|#{1,6}\s|>|[-*+]\s+|\d+[.)]\s+)/.test(lines[index])
      && !(lines[index].includes("|") && index + 1 < lines.length && isTableDivider(lines[index + 1]))) {
      paragraph.push(lines[index++]);
    }
    blocks.push(`<p>${inline(paragraph.join(" "), options)}</p>`);
  }
  return blocks.join("");
}

export function renderMarkdown(markdown, options) {
  return renderBlocks(markdown, options);
}

export const render = renderMarkdown;

export const ReadmeMarkdown = {
  render: renderMarkdown,
  resolveUrl,
  escapeText,
  encodeReadmePath,
};
