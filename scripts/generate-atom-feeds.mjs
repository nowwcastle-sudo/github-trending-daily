import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseJsonStrict } from "./build-pages-artifact.mjs";
import { FIELD_TAG_IDS, FORM_TAG_IDS, TAG_RULE_VERSION } from "./classification-judgments.mjs";
import { atomicWriteFiles } from "./lib/fs-utils.mjs";

export const ATOM_NAMESPACE = "http://www.w3.org/2005/Atom";
export const SITE_URL = "https://nowwcastle-sudo.github.io/github-trending-daily/";
export const HELD_SUMMARY_PREFIX = "[요약 검증 중] ";

const SNAPSHOT_SCHEME = `${SITE_URL}snapshot`;
const STATS_DATE_SCHEME = `${SITE_URL}stats-date`;
const FEED_TITLE_CURRENT = "GITHUB INSIGHT — Current repositories";
const FEED_TITLE_CHANGES = "GITHUB INSIGHT — New and re-entered repositories";
const FEED_AUTHOR_NAME = "GITHUB INSIGHT";
const SUMMARY_STATUSES = new Set(["verified", "retained", "held", "degraded"]);
const CHANGE_LABELS = Object.freeze({ new: "신규", reentered: "재진입" });
const CHANGE_SUMMARIES = Object.freeze({
  new: "baseline 이후 처음 관측된 저장소입니다.",
  reentered: "직전 목록에서 빠졌다가 다시 등장한 저장소입니다.",
});

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CATALOG = path.join(REPOSITORY_ROOT, "data", "catalog.json");
const DEFAULT_MEMBERSHIP = path.join(REPOSITORY_ROOT, "data", "membership-history.json");
const DEFAULT_SUMMARIES = path.join(REPOSITORY_ROOT, "data", "summaries", "en.json");
const DEFAULT_FEED = path.join(REPOSITORY_ROOT, "feed.xml");
const DEFAULT_CHANGES = path.join(REPOSITORY_ROOT, "changes.xml");

const SNAPSHOT_RE = /^\d{14}-[a-f0-9]{16}$/;
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INVALID_XML_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
const XML_NAME_STICKY_RE = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const ENTITY_STICKY_RE = /&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/y;
const MAX_XML_DEPTH = 32;
const FEED_CHILD_ELEMENTS = new Set(["id", "title", "updated", "author", "category", "link", "entry"]);
const AUTHOR_CHILD_ELEMENTS = new Set(["name"]);
const FEED_ENTRY_CHILD_ELEMENTS = new Set(["id", "title", "updated", "link", "summary"]);
const CHANGES_ENTRY_CHILD_ELEMENTS = new Set(["id", "title", "updated", "link", "category", "summary"]);

function inputError() {
  return new Error("Atom input is invalid");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertValidXmlText(value) {
  if (typeof value !== "string" || INVALID_XML_CHAR_RE.test(value)) {
    throw inputError();
  }
}

function escapeXmlText(value) {
  assertValidXmlText(value);
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXmlAttr(value) {
  assertValidXmlText(value);
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isValidXmlCodePoint(cp) {
  return (
    cp === 0x9
    || cp === 0xa
    || cp === 0xd
    || (cp >= 0x20 && cp <= 0xd7ff)
    || (cp >= 0xe000 && cp <= 0xfffd)
    || (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXmlEntities(raw) {
  let out = "";
  let index = 0;
  while (index < raw.length) {
    const amp = raw.indexOf("&", index);
    if (amp === -1) {
      out += raw.slice(index);
      break;
    }
    out += raw.slice(index, amp);
    ENTITY_STICKY_RE.lastIndex = amp;
    const match = ENTITY_STICKY_RE.exec(raw);
    if (!match) throw inputError();
    const [full, named, decimalDigits, hexDigits] = match;
    if (named === "amp") out += "&";
    else if (named === "lt") out += "<";
    else if (named === "gt") out += ">";
    else if (named === "quot") out += '"';
    else if (named === "apos") out += "'";
    else {
      const cp = decimalDigits !== undefined
        ? Number.parseInt(decimalDigits, 10)
        : Number.parseInt(hexDigits, 16);
      if (!Number.isSafeInteger(cp) || !isValidXmlCodePoint(cp)) {
        throw inputError();
      }
      out += String.fromCodePoint(cp);
    }
    index = amp + full.length;
  }
  return out;
}

function parseTimestamp(value) {
  if (typeof value !== "string" || !UTC_RE.test(value)) {
    throw inputError();
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw inputError();
  }
  return ms;
}

function parseDateOnly(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw inputError();
  }
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw inputError();
  }
  return value;
}

function validateSlug(value, { canonical = false } = {}) {
  if (typeof value !== "string" || !SLUG_RE.test(value)) {
    throw inputError();
  }
  if (canonical && value !== value.toLowerCase()) {
    throw inputError();
  }
  return value;
}

function validateOrderedTags(value, allowed, { field = false } = {}) {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
    throw inputError();
  }
  if (new Set(value).size !== value.length) {
    throw inputError();
  }
  if (field && value.length === 1 && value[0] === "unclassified") {
    return value;
  }
  if (field && (value.length === 0 || value.includes("unclassified"))) {
    throw inputError();
  }
  for (let i = 0; i < value.length; i += 1) {
    const pos = allowed.indexOf(value[i]);
    if (pos === -1 || (i > 0 && allowed.indexOf(value[i - 1]) >= pos)) {
      throw inputError();
    }
  }
  return value;
}

function validateSnapshotId(value, generatedAt) {
  if (typeof value !== "string" || !SNAPSHOT_RE.test(value)) {
    throw inputError();
  }
  const expected = createHash("sha256")
    .update(`${generatedAt}|run-context-v1`, "utf8")
    .digest("hex")
    .slice(0, 16);
  const digits = generatedAt.replace(/\D/g, "").slice(0, 14);
  if (value !== `${digits}-${expected}`) {
    throw inputError();
  }
  return value;
}

function validateCatalog(catalog) {
  if (!isPlainObject(catalog) || catalog.version !== 1) {
    throw inputError();
  }
  const generatedAt = catalog.generatedAt;
  const generatedMs = parseTimestamp(generatedAt);
  const snapshotId = validateSnapshotId(catalog.snapshotId, generatedAt);
  const statsDate = parseDateOnly(catalog.statsDate);
  const kstDate = new Date(generatedMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (kstDate !== statsDate) {
    throw inputError();
  }
  const repos = catalog.repos;
  if (!Array.isArray(repos) || repos.length < 1 || repos.length > 75) {
    throw inputError();
  }
  const seen = new Set();
  for (const repo of repos) {
    if (!isPlainObject(repo)) throw inputError();
    const slug = validateSlug(repo.slug);
    const lowered = slug.toLowerCase();
    if (seen.has(lowered)) throw inputError();
    seen.add(lowered);
    if (typeof repo.name !== "string" || !repo.name.trim()) throw inputError();
    if (typeof repo.desc !== "string" || repo.desc.length > 10_000) throw inputError();
    if (!SUMMARY_STATUSES.has(repo.summary_status)) throw inputError();
    if (repo.tag_rule_version !== TAG_RULE_VERSION) throw inputError();
    validateOrderedTags(repo.field_tags, FIELD_TAG_IDS, { field: true });
    validateOrderedTags(repo.form_tags, FORM_TAG_IDS);
  }
  return snapshotId;
}

function arraysEqual(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((item, index) => item === right[index]);
}

function validateMembership(history, catalog) {
  if (!isPlainObject(history) || history.version !== 1) {
    throw inputError();
  }
  const snapshots = history.snapshots;
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw inputError();
  }
  const latestSnap = snapshots.at(-1);
  if (
    !isPlainObject(latestSnap)
    || latestSnap.snapshotId !== catalog.snapshotId
    || latestSnap.generatedAt !== catalog.generatedAt
    || latestSnap.statsDate !== catalog.statsDate
    || !arraysEqual(latestSnap.slugs, catalog.repos.map(repo => repo.slug))
  ) {
    throw inputError();
  }
  const events = history.events === undefined ? [] : history.events;
  if (!Array.isArray(events)) {
    throw inputError();
  }
  const seenEvents = new Set();
  const targetMs = parseTimestamp(catalog.generatedAt);
  for (const event of events) {
    if (!isPlainObject(event)) throw inputError();
    if (event.status !== "new" && event.status !== "reentered") throw inputError();
    if (!Number.isSafeInteger(event.ordinal) || event.ordinal < 0) throw inputError();
    const slug = validateSlug(event.slug, { canonical: true });
    const displaySlug = validateSlug(event.displaySlug);
    if (displaySlug.toLowerCase() !== slug) throw inputError();
    const eventMs = parseTimestamp(event.generatedAt);
    if (eventMs > targetMs) throw inputError();
    parseDateOnly(event.statsDate);
    validateSnapshotId(event.snapshotId, event.generatedAt);
    const identity = `${event.snapshotId}\0${slug}\0${event.status}`;
    if (seenEvents.has(identity)) throw inputError();
    seenEvents.add(identity);
  }
  return history;
}

export function selectChangeEvents(history) {
  const events = Array.isArray(history?.events) ? [...history.events] : [];
  events.sort((left, right) => {
    const timeDiff = parseTimestamp(right.generatedAt) - parseTimestamp(left.generatedAt);
    if (timeDiff !== 0) return timeDiff;
    return left.ordinal - right.ordinal;
  });
  return events.slice(0, 100);
}

export function currentSummary(repo, summariesMap = null) {
  const prefix = repo.summary_status === "held" ? HELD_SUMMARY_PREFIX : "";
  const description = typeof repo.desc === "string" ? repo.desc.trim() : "";
  if (description) {
    return `${prefix}${description}`;
  }
  if (repo.summary_status !== "held" && summariesMap && Object.hasOwn(summariesMap, repo.slug)) {
    const goal = typeof summariesMap[repo.slug]?.goal === "string"
      ? summariesMap[repo.slug].goal.trim()
      : "";
    if (goal) {
      return `${prefix}${goal}`;
    }
  }
  return `${prefix}${repo.name}`;
}

function changeId(event) {
  const identity = `${event.generatedAt}|${event.status}|${event.slug}`;
  return `${SITE_URL}changes.xml#${encodeURIComponent(identity)}`;
}

function renderTag(indent, name, attrs = {}, text = null) {
  const pad = "  ".repeat(indent);
  const attrString = Object.entries(attrs)
    .map(([key, value]) => ` ${key}="${escapeXmlAttr(value)}"`)
    .join("");
  if (text === null) {
    return `${pad}<${name}${attrString} />`;
  }
  return `${pad}<${name}${attrString}>${escapeXmlText(text)}</${name}>`;
}

function renderFeedLines(feedId, title, updated, snapshotId, statsDate, entryLines) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<feed xmlns="${ATOM_NAMESPACE}">`,
    renderTag(1, "id", {}, feedId),
    renderTag(1, "title", {}, title),
    renderTag(1, "updated", {}, updated),
    "  <author>",
    renderTag(2, "name", {}, FEED_AUTHOR_NAME),
    "  </author>",
    renderTag(1, "category", { scheme: SNAPSHOT_SCHEME, term: snapshotId }),
    renderTag(1, "category", { scheme: STATS_DATE_SCHEME, term: statsDate }),
    renderTag(1, "link", { rel: "self", type: "application/atom+xml", href: feedId }),
    renderTag(1, "link", { rel: "alternate", type: "text/html", href: SITE_URL }),
    ...entryLines,
    "</feed>",
    "",
  ].join("\n");
}

function renderCurrentFeedXml(catalog, summariesMap = null) {
  const entryLines = [];
  for (const repo of catalog.repos) {
    const displaySlug = repo.slug;
    const repositoryUrl = `https://github.com/${displaySlug}`;
    entryLines.push(
      "  <entry>",
      renderTag(2, "id", {}, `https://github.com/${displaySlug.toLowerCase()}`),
      renderTag(2, "title", {}, displaySlug),
      renderTag(2, "updated", {}, catalog.generatedAt),
      renderTag(2, "link", { rel: "alternate", type: "text/html", href: repositoryUrl }),
      renderTag(2, "summary", { type: "text" }, currentSummary(repo, summariesMap)),
      "  </entry>",
    );
  }
  return renderFeedLines(
    `${SITE_URL}feed.xml`,
    FEED_TITLE_CURRENT,
    catalog.generatedAt,
    catalog.snapshotId,
    catalog.statsDate,
    entryLines,
  );
}

function renderChangesFeedXml(catalog, events) {
  const entryLines = [];
  for (const event of events) {
    const repositoryUrl = `https://github.com/${event.displaySlug}`;
    entryLines.push(
      "  <entry>",
      renderTag(2, "id", {}, changeId(event)),
      renderTag(2, "title", {}, `${event.displaySlug} ${CHANGE_LABELS[event.status]}`),
      renderTag(2, "updated", {}, event.generatedAt),
      renderTag(2, "link", { rel: "alternate", type: "text/html", href: repositoryUrl }),
      renderTag(2, "category", { term: event.status }),
      renderTag(2, "summary", { type: "text" }, CHANGE_SUMMARIES[event.status]),
      "  </entry>",
    );
  }
  return renderFeedLines(
    `${SITE_URL}changes.xml`,
    FEED_TITLE_CHANGES,
    catalog.generatedAt,
    catalog.snapshotId,
    catalog.statsDate,
    entryLines,
  );
}

function parseAtomXml(input) {
  let text;
  if (Buffer.isBuffer(input)) {
    if (input.length === 0) throw inputError();
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    } catch {
      throw inputError();
    }
  } else if (typeof input === "string") {
    text = input;
  } else {
    throw inputError();
  }

  if (text.startsWith("\uFEFF")) {
    text = text.slice(1);
  }
  if (!text.trim() || INVALID_XML_CHAR_RE.test(text) || /<!(?:DOCTYPE|ENTITY)/i.test(text)) {
    throw inputError();
  }

  let index = 0;

  const isWs = ch => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
  const skipWs = () => {
    while (index < text.length && isWs(text[index])) index += 1;
  };
  const skipComment = () => {
    index += 4; // skip "<!--"
    const end = text.indexOf("-->", index);
    if (end === -1) throw inputError();
    const body = text.slice(index, end);
    if (body.includes("--")) throw inputError();
    index = end + 3;
  };
  const skipMisc = () => {
    while (index < text.length) {
      skipWs();
      if (text.startsWith("<!--", index)) {
        skipComment();
      } else {
        break;
      }
    }
  };

  if (text.startsWith("<?xml", index)) {
    const declEnd = text.indexOf("?>", index + 5);
    if (declEnd === -1 || (index + 5 < declEnd && !isWs(text[index + 5]))) {
      throw inputError();
    }
    const declBody = text.slice(index + 5, declEnd);
    if (declBody.includes("<") || declBody.includes("?>")) throw inputError();
    index = declEnd + 2;
  }

  skipMisc();
  if (index >= text.length || text[index] !== "<" || text.startsWith("<?", index) || text.startsWith("<!", index)) {
    throw inputError();
  }

  const readName = () => {
    XML_NAME_STICKY_RE.lastIndex = index;
    const match = XML_NAME_STICKY_RE.exec(text);
    if (!match) throw inputError();
    index += match[0].length;
    return match[0];
  };

  const readAttributes = () => {
    const attrs = Object.create(null);
    while (index < text.length) {
      const beforeWs = index;
      skipWs();
      if (text[index] === ">" || text.startsWith("/>", index)) {
        break;
      }
      if (index === beforeWs) throw inputError();
      const attrName = readName();
      if (Object.hasOwn(attrs, attrName)) throw inputError();
      skipWs();
      if (text[index] !== "=") throw inputError();
      index += 1;
      skipWs();
      const quote = text[index];
      if (quote !== '"' && quote !== "'") throw inputError();
      index += 1;
      const closeQuote = text.indexOf(quote, index);
      if (closeQuote === -1) throw inputError();
      const rawValue = text.slice(index, closeQuote);
      if (rawValue.includes("<")) throw inputError();
      attrs[attrName] = decodeXmlEntities(rawValue);
      index = closeQuote + 1;
    }
    return attrs;
  };

  const parseElement = (depth = 0) => {
    if (depth > MAX_XML_DEPTH) throw inputError();
    if (text[index] !== "<") throw inputError();
    index += 1;
    const name = readName();
    const attrs = readAttributes();
    if (text.startsWith("/>", index)) {
      index += 2;
      return { name, attrs, children: [], text: "" };
    }
    if (text[index] !== ">") throw inputError();
    index += 1;

    const children = [];
    const textParts = [];
    while (index < text.length) {
      if (text[index] === "<") {
        if (text.startsWith("</", index)) {
          index += 2;
          const closeName = readName();
          if (closeName !== name) throw inputError();
          skipWs();
          if (text[index] !== ">") throw inputError();
          index += 1;
          return { name, attrs, children, text: textParts.join("") };
        }
        if (text.startsWith("<!--", index)) {
          skipComment();
          continue;
        }
        if (text.startsWith("<?", index) || text.startsWith("<!", index)) {
          throw inputError();
        }
        children.push(parseElement(depth + 1));
      } else {
        const nextTag = text.indexOf("<", index);
        if (nextTag === -1) throw inputError();
        const rawText = text.slice(index, nextTag);
        if (rawText.includes("]]>")) throw inputError();
        textParts.push(decodeXmlEntities(rawText));
        index = nextTag;
      }
    }
    throw inputError();
  };

  const root = parseElement();
  skipMisc();
  if (index !== text.length) throw inputError();
  if (root.name !== "feed" || root.attrs.xmlns !== ATOM_NAMESPACE) {
    throw inputError();
  }
  return root;
}

function childElements(parent, name) {
  return parent.children.filter(child => child.name === name);
}

function assertAllowedChildren(parent, allowed) {
  for (const child of parent.children) {
    if (!allowed.has(child.name)) {
      throw inputError();
    }
  }
}

function oneText(parent, name) {
  const matches = childElements(parent, name);
  if (matches.length !== 1 || matches[0].children.length !== 0 || !matches[0].text) {
    throw inputError();
  }
  return matches[0].text;
}

function oneLink(parent) {
  const links = childElements(parent, "link");
  if (
    links.length !== 1
    || links[0].children.length !== 0
    || links[0].attrs.rel !== "alternate"
    || links[0].attrs.type !== "text/html"
  ) {
    throw inputError();
  }
  return links[0].attrs.href;
}

function validateHeader(root, feedId, title, catalog) {
  assertAllowedChildren(root, FEED_CHILD_ELEMENTS);
  if (
    oneText(root, "id") !== feedId
    || oneText(root, "title") !== title
    || oneText(root, "updated") !== catalog.generatedAt
  ) {
    throw inputError();
  }
  const categories = childElements(root, "category");
  if (categories.some(item => item.children.length !== 0)) {
    throw inputError();
  }
  const expectedCategories = new Set([
    `${SNAPSHOT_SCHEME}\0${catalog.snapshotId}`,
    `${STATS_DATE_SCHEME}\0${catalog.statsDate}`,
  ]);
  const actualCategories = new Set(categories.map(item => `${item.attrs.scheme ?? ""}\0${item.attrs.term ?? ""}`));
  if (
    categories.length !== 2
    || actualCategories.size !== expectedCategories.size
    || [...expectedCategories].some(item => !actualCategories.has(item))
  ) {
    throw inputError();
  }

  const authors = childElements(root, "author");
  for (const author of authors) {
    assertAllowedChildren(author, AUTHOR_CHILD_ELEMENTS);
  }
  const authorNames = authors.flatMap(author => childElements(author, "name"));
  if (
    authorNames.length !== 1
    || authorNames[0].children.length !== 0
    || authorNames[0].text !== FEED_AUTHOR_NAME
  ) {
    throw inputError();
  }

  const links = childElements(root, "link");
  if (links.some(link => link.children.length !== 0)) {
    throw inputError();
  }
  const expectedLinks = new Set([
    `self\0application/atom+xml\0${feedId}`,
    `alternate\0text/html\0${SITE_URL}`,
  ]);
  const actualLinks = new Set(
    links.map(link => `${link.attrs.rel ?? ""}\0${link.attrs.type ?? ""}\0${link.attrs.href ?? ""}`),
  );
  if (
    links.length !== 2
    || actualLinks.size !== expectedLinks.size
    || [...expectedLinks].some(item => !actualLinks.has(item))
  ) {
    throw inputError();
  }
}

function validateDocuments(catalog, events, feedRoot, changesRoot, summariesMap = null) {
  validateHeader(feedRoot, `${SITE_URL}feed.xml`, FEED_TITLE_CURRENT, catalog);
  validateHeader(changesRoot, `${SITE_URL}changes.xml`, FEED_TITLE_CHANGES, catalog);

  const currentEntries = childElements(feedRoot, "entry");
  if (currentEntries.length !== catalog.repos.length) {
    throw inputError();
  }
  const currentIds = new Set();
  for (let i = 0; i < currentEntries.length; i += 1) {
    const entry = currentEntries[i];
    assertAllowedChildren(entry, FEED_ENTRY_CHILD_ELEMENTS);
    const repo = catalog.repos[i];
    const entryId = oneText(entry, "id");
    currentIds.add(entryId);
    if (
      entryId !== `https://github.com/${repo.slug.toLowerCase()}`
      || oneText(entry, "title") !== repo.slug
      || oneText(entry, "updated") !== catalog.generatedAt
      || oneLink(entry) !== `https://github.com/${repo.slug}`
    ) {
      throw inputError();
    }
    const summaries = childElements(entry, "summary");
    if (
      summaries.length !== 1
      || summaries[0].children.length !== 0
      || summaries[0].attrs.type !== "text"
      || summaries[0].text !== currentSummary(repo, summariesMap)
    ) {
      throw inputError();
    }
  }
  if (currentIds.size !== currentEntries.length) {
    throw inputError();
  }

  const changeEntries = childElements(changesRoot, "entry");
  if (changeEntries.length !== events.length || changeEntries.length > 100) {
    throw inputError();
  }
  const changeIds = new Set();
  for (let i = 0; i < changeEntries.length; i += 1) {
    const entry = changeEntries[i];
    assertAllowedChildren(entry, CHANGES_ENTRY_CHILD_ELEMENTS);
    const event = events[i];
    const entryId = oneText(entry, "id");
    changeIds.add(entryId);
    if (
      entryId !== changeId(event)
      || oneText(entry, "title") !== `${event.displaySlug} ${CHANGE_LABELS[event.status]}`
      || oneText(entry, "updated") !== event.generatedAt
      || oneLink(entry) !== `https://github.com/${event.displaySlug}`
    ) {
      throw inputError();
    }
    const categories = childElements(entry, "category");
    if (categories.length !== 1 || categories[0].children.length !== 0 || categories[0].attrs.term !== event.status) {
      throw inputError();
    }
    const summaries = childElements(entry, "summary");
    if (
      summaries.length !== 1
      || summaries[0].children.length !== 0
      || summaries[0].attrs.type !== "text"
      || !summaries[0].text.trim()
    ) {
      throw inputError();
    }
  }
  if (changeIds.size !== changeEntries.length) {
    throw inputError();
  }

  return { current: currentEntries.length, changes: changeEntries.length };
}

async function readBytesOrNull(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    return await readFile(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export async function generateAtomFeeds(
  catalog,
  membershipHistory,
  feedPath,
  changesPath,
  summariesMap = null,
  options = {},
) {
  validateCatalog(catalog);
  validateMembership(membershipHistory, catalog);
  const events = selectChangeEvents(membershipHistory);
  const feedXml = renderCurrentFeedXml(catalog, summariesMap);
  const changesXml = renderChangesFeedXml(catalog, events);

  validateDocuments(catalog, events, parseAtomXml(feedXml), parseAtomXml(changesXml), summariesMap);

  const feedBytes = Buffer.from(feedXml, "utf8");
  const changesBytes = Buffer.from(changesXml, "utf8");

  const [existingFeed, existingChanges] = await Promise.all([
    readBytesOrNull(feedPath),
    readBytesOrNull(changesPath),
  ]);
  if (
    existingFeed !== null
    && existingChanges !== null
    && existingFeed.equals(feedBytes)
    && existingChanges.equals(changesBytes)
  ) {
    return false;
  }

  const writeFiles = options.writeFiles ?? atomicWriteFiles;
  await writeFiles([
    { path: feedPath, content: feedBytes, encoding: "utf8" },
    { path: changesPath, content: changesBytes, encoding: "utf8" },
  ]);
  return true;
}

async function readXmlDocument(filePath) {
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch {
    throw inputError();
  }
  return parseAtomXml(bytes);
}

export async function validateAtomPublication(
  catalog,
  membershipHistory,
  feedPath,
  changesPath,
  summariesMap = null,
) {
  validateCatalog(catalog);
  validateMembership(membershipHistory, catalog);
  const events = selectChangeEvents(membershipHistory);
  const [feedRoot, changesRoot] = await Promise.all([
    readXmlDocument(feedPath),
    readXmlDocument(changesPath),
  ]);
  return validateDocuments(catalog, events, feedRoot, changesRoot, summariesMap);
}

export async function loadJson(filePath) {
  try {
    const bytes = await readFile(filePath);
    return parseJsonStrict(bytes, "Atom input");
  } catch {
    throw inputError();
  }
}

function parseCliArgs(argv) {
  const args = {
    catalog: DEFAULT_CATALOG,
    membership: DEFAULT_MEMBERSHIP,
    summaries: DEFAULT_SUMMARIES,
    feed: DEFAULT_FEED,
    changes: DEFAULT_CHANGES,
    validateOnly: false,
  };
  const pathFlags = new Set(["catalog", "membership", "summaries", "feed", "changes"]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--validate-only") {
      args.validateOnly = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw inputError();
    }
    const eqIndex = token.indexOf("=");
    let key;
    let value;
    if (eqIndex !== -1) {
      key = token.slice(2, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      key = token.slice(2);
      value = argv[++i];
    }
    if (!pathFlags.has(key) || typeof value !== "string" || !value) {
      throw inputError();
    }
    args[key] = path.resolve(value);
  }
  return args;
}

export async function runAtomFeedsCli(argv = process.argv.slice(2)) {
  try {
    const args = parseCliArgs(argv);
    const [catalog, membership] = await Promise.all([
      loadJson(args.catalog),
      loadJson(args.membership),
    ]);
    let summariesMap = {};
    let hasSummariesFile = false;
    try {
      const info = await stat(args.summaries);
      hasSummariesFile = info.isFile();
    } catch (error) {
      if (error?.code !== "ENOENT") throw inputError();
    }
    if (hasSummariesFile) {
      const summariesPayload = await loadJson(args.summaries);
      if (summariesPayload?.summaries !== undefined && !isPlainObject(summariesPayload.summaries)) {
        throw inputError();
      }
      summariesMap = summariesPayload?.summaries ?? {};
    }

    if (args.validateOnly) {
      const counts = await validateAtomPublication(catalog, membership, args.feed, args.changes, summariesMap);
      console.log(`atom_validated=current:${counts.current} changes:${counts.changes}`);
    } else {
      const changed = await generateAtomFeeds(catalog, membership, args.feed, args.changes, summariesMap);
      console.log(`atom_changed=${changed}`);
    }
    return 0;
  } catch {
    console.error("error: Atom generation failed");
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runAtomFeedsCli().then(code => {
    process.exitCode = code;
  });
}
