import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  EXCLUDED_INTERNAL_PATHS,
  REQUIRED_PUBLIC_SRC_MODULES,
  parseJsonStrict,
  validateCatalogDocument,
  validateDeploymentManifest,
} from "./build-pages-artifact.mjs";
import { slugToFile } from "./lib/fs-utils.mjs";

const SHA_RE = /^[a-f0-9]{40}$/;
const SNAPSHOT_RE = /^[0-9]{14}-[a-f0-9]{16}$/;
const LOCALES = Object.freeze(["en", "ko", "zh-CN", "es", "ja"]);
const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const FETCH_RETRY_DELAYS_MS = Object.freeze([250, 1_000]);

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

async function fetchBytes(url, { expectedStatus = 200, deadline = Date.now() + 120_000 } = {}) {
  for (let attempt = 0; attempt <= FETCH_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("production probe deadline exceeded");
      const response = await fetch(url, {
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(Math.min(15_000, remaining)),
      });
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > 16 * 1024 * 1024) {
        throw new Error(`response body too large for ${new URL(url).pathname}`);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) throw new Error(`response body too large for ${new URL(url).pathname}`);
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      if (response.status !== expectedStatus) {
        const error = new Error(`unexpected HTTP status for ${new URL(url).pathname}: ${response.status}`);
        error.transient = TRANSIENT_HTTP_STATUSES.has(response.status);
        throw error;
      }
      return { bytes, contentType: response.headers.get("content-type") ?? "", status: response.status };
    } catch (error) {
      const transport = ["AbortError", "TimeoutError", "TypeError"].includes(error?.name)
        || error?.code === "ERR_ASSERTION";
      if (attempt >= FETCH_RETRY_DELAYS_MS.length || (error?.transient !== true && !transport)) throw error;
      const delay = FETCH_RETRY_DELAYS_MS[attempt];
      if (deadline - Date.now() <= delay) throw new Error("production probe deadline exceeded");
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw new Error("production probe failed");
}

function withProbe(baseUrl, relative, snapshotId) {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const url = new URL(relative, base);
  if (snapshotId !== null) url.searchParams.set("probe", snapshotId);
  return url.href;
}

function assertMime(relative, contentType, bytes) {
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  const expected = relative.endsWith(".html") ? "text/html"
    : relative.endsWith(".css") ? "text/css"
      : relative.endsWith(".js") ? "application/javascript"
        : relative.endsWith(".json") ? "application/json"
          : relative.endsWith(".xml") ? "application/xml"
            : relative.endsWith(".txt") ? "text/plain"
              : relative.endsWith(".png") ? "image/png"
                : "application/octet-stream";
  if (mediaType !== expected) throw new Error(`wrong MIME-critical payload: ${relative}`);
  if (relative === "index.html" && !bytes.toString("utf8").includes("<")) throw new Error("wrong MIME-critical HTML payload");
}

function atomEntries(xml) {
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(match => match[1]);
  for (const entry of entries) {
    const summary = /<summary\s+type="text">([\s\S]*?)<\/summary>/.exec(entry)?.[1]?.trim();
    if (!summary) throw new Error("Atom entry has an empty summary");
  }
  return entries;
}

function oneMatch(value, pattern, label) {
  const matches = [...value.matchAll(pattern)];
  if (matches.length !== 1) throw new Error(`invalid ${label}`);
  return matches[0][1];
}

function canonicalUtc(value) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && new Date(value).toISOString() === value;
}

function validateAtomHeader(xml, { kind, generatedAt, snapshotId, statsDate }) {
  if ((xml.match(/<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/g) ?? []).length !== 1
      || (xml.match(/<\/feed>/g) ?? []).length !== 1) {
    throw new Error(`invalid ${kind} Atom root`);
  }
  const updated = oneMatch(xml, /<feed[\s\S]*?<updated>([^<]+)<\/updated>/g, `${kind} Atom updated`);
  if (updated !== generatedAt || !canonicalUtc(updated)) throw new Error(`stale ${kind} Atom updated`);
  const entryStart = xml.indexOf("<entry>");
  const header = xml.slice(0, entryStart >= 0 ? entryStart : xml.indexOf("</feed>"));
  const expectedId = `https://nowwcastle-sudo.github.io/github-trending-daily/${kind === "current" ? "feed.xml" : "changes.xml"}`;
  const expectedTitle = kind === "current"
    ? "GITHUB INSIGHT — Current repositories"
    : "GITHUB INSIGHT — New and re-entered repositories";
  if (oneMatch(header, /<id>([^<]+)<\/id>/g, `${kind} Atom id`) !== expectedId
      || oneMatch(header, /<title>([^<]+)<\/title>/g, `${kind} Atom title`) !== expectedTitle
      || !header.includes(`<link rel="self" type="application/atom+xml" href="${expectedId}" />`)
      || !header.includes('<link rel="alternate" type="text/html" href="https://nowwcastle-sudo.github.io/github-trending-daily/" />')) {
    throw new Error(`invalid ${kind} Atom header`);
  }
  const categories = [...header.matchAll(/<category scheme="([^"]+)" term="([^"]+)" \/>/g)].map(match => [match[1], match[2]]);
  const expected = [
    ["https://nowwcastle-sudo.github.io/github-trending-daily/snapshot", snapshotId],
    ["https://nowwcastle-sudo.github.io/github-trending-daily/stats-date", statsDate],
  ];
  if (JSON.stringify(categories.sort()) !== JSON.stringify(expected.sort())) {
    throw new Error(`invalid ${kind} Atom run identity`);
  }
}

export function validateCurrentAtom(xml, latest) {
  validateAtomHeader(xml, { kind: "current", generatedAt: latest.generatedAt, snapshotId: latest.snapshotId, statsDate: latest.statsDate });
  const entries = atomEntries(xml);
  if (entries.length !== latest.repos.length) throw new Error("current Atom entry count mismatch");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const slug = latest.repos[index].slug;
    const repositoryUrl = `https://github.com/${slug}`;
    const stableRepositoryId = `https://github.com/${slug.toLowerCase()}`;
    if (oneMatch(entry, /<id>([^<]+)<\/id>/g, "current Atom id") !== stableRepositoryId
        || oneMatch(entry, /<title>([^<]+)<\/title>/g, "current Atom title") !== slug
        || oneMatch(entry, /<updated>([^<]+)<\/updated>/g, "current Atom timestamp") !== latest.generatedAt
        || !entry.includes(`<link rel="alternate" type="text/html" href="${repositoryUrl}" />`)) {
      throw new Error("current Atom entry identity mismatch");
    }
  }
  return entries;
}

export function validateChangesAtom(xml, latest) {
  validateAtomHeader(xml, { kind: "changes", generatedAt: latest.generatedAt, snapshotId: latest.snapshotId, statsDate: latest.statsDate });
  const entries = atomEntries(xml);
  const ids = new Set();
  const identities = new Set();
  const normalized = [];
  for (const entry of entries) {
    const id = oneMatch(entry, /<id>([^<]+)<\/id>/g, "change Atom id");
    const title = oneMatch(entry, /<title>([^<]+)<\/title>/g, "change Atom title");
    const updated = oneMatch(entry, /<updated>([^<]+)<\/updated>/g, "change Atom timestamp");
    const link = oneMatch(entry, /<link rel="alternate" type="text\/html" href="([^"]+)" \/>/g, "change Atom link");
    const status = oneMatch(entry, /<category term="(new|reentered)" \/>/g, "change Atom category");
    const slug = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(link)?.[1];
    const eventIdentity = `${updated}\0${slug?.toLowerCase()}\0${status}`;
    if (ids.has(id) || !canonicalUtc(updated) || Date.parse(updated) > Date.parse(latest.generatedAt)
        || !slug || identities.has(eventIdentity)
        || title !== `${slug} ${status === "new" ? "신규" : "재진입"}`
        || id !== `https://nowwcastle-sudo.github.io/github-trending-daily/changes.xml#${encodeURIComponent(`${updated}|${status}|${slug.toLowerCase()}`)}`) {
      throw new Error("change Atom entry provenance mismatch");
    }
    ids.add(id);
    identities.add(eventIdentity);
    normalized.push({ slug: slug.toLowerCase(), status, updated });
  }
  return normalized;
}

async function verifyPayload({ baseUrl, manifest, manifestBytes, deadline }) {
  const bodies = new Map();
  for (const [relative, expectedHash] of Object.entries(manifest.files)) {
    if (EXCLUDED_INTERNAL_PATHS.includes(relative)) {
      throw new Error(`internal file exposed in manifest: ${relative}`);
    }
    const { bytes, contentType } = await fetchBytes(withProbe(baseUrl, relative, manifest.snapshotId), { deadline });
    if (hash(bytes) !== expectedHash) throw new Error(`published file hash mismatch: ${relative}`);
    assertMime(relative, contentType, bytes);
    bodies.set(relative, bytes);
  }

  const required = [
    "index.html",
    "styles.css",
    ...REQUIRED_PUBLIC_SRC_MODULES,
    "data/catalog.json",
    "data/latest.json",
    "star-history.json",
    "feed.xml",
    "changes.xml",
    "robots.txt",
    "sitemap.xml",
    "llms.txt",
    "llms-full.txt",
    "og-image.png",
    ...LOCALES.map(locale => `data/i18n/${locale}.json`),
    ...LOCALES.map(locale => `data/summaries/${locale}.json`),
  ];
  for (const relative of required) {
    if (!bodies.has(relative)) throw new Error(`missing required probe input: ${relative}`);
  }

  const indexHtml = bodies.get("index.html").toString("utf8");
  for (const snippet of [
    'src="src/theme-init.js"',
    'href="styles.css"',
    'src="src/app.bundle.js"',
    '<meta http-equiv="Content-Security-Policy"',
  ]) {
    if (!indexHtml.includes(snippet)) {
      throw new Error(`index.html missing required contract element: ${snippet}`);
    }
  }
  for (const marker of ["TRENDING-NOSCRIPT", "TRENDING-JSONLD", "TRENDING-DATE"]) {
    const startTag = `<!-- GENERATED:${marker}:START -->`;
    const endTag = `<!-- GENERATED:${marker}:END -->`;
    const startIdx = indexHtml.indexOf(startTag);
    const endIdx = indexHtml.indexOf(endTag);
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx
        || indexHtml.split(startTag).length - 1 !== 1
        || indexHtml.split(endTag).length - 1 !== 1) {
      throw new Error(`invalid index.html marker pair: ${marker}`);
    }
  }

  const catalog = validateCatalogDocument(parseJsonStrict(bodies.get("data/catalog.json"), "catalog JSON"));
  const latest = parseJsonStrict(bodies.get("data/latest.json"), "latest JSON");
  if (catalog.snapshotId !== manifest.snapshotId || latest.snapshotId !== manifest.snapshotId) {
    throw new Error("snapshotId mismatch between manifest, catalog, and latest");
  }
  if (!exactKeys(latest, ["snapshotId", "generatedAt", "statsDate", "count", "repos"])
      || latest.count !== catalog.repos.length
      || latest.repos.length !== catalog.repos.length) {
    throw new Error("latest identity/count mismatch");
  }

  for (const locale of LOCALES) {
    const i18n = parseJsonStrict(bodies.get(`data/i18n/${locale}.json`), `i18n ${locale}`);
    if (!i18n || typeof i18n !== "object" || Array.isArray(i18n) || Object.keys(i18n).length === 0) {
      throw new Error(`invalid i18n dictionary: ${locale}`);
    }
    const summaryFile = parseJsonStrict(bodies.get(`data/summaries/${locale}.json`), `summaries ${locale}`);
    if (summaryFile.locale !== locale || !summaryFile.summaries || typeof summaryFile.summaries !== "object") {
      throw new Error(`invalid summaries file: ${locale}`);
    }
  }

  for (const repo of catalog.repos) {
    const readmePath = `data/readmes/${slugToFile(repo.slug)}`;
    if (!bodies.has(readmePath)) {
      throw new Error(`missing static README cache for ${repo.slug}`);
    }
    const readmeEntry = parseJsonStrict(bodies.get(readmePath), readmePath);
    if (readmeEntry.slug !== repo.slug || !readmeEntry.canonical || !Array.isArray(readmeEntry.variants)) {
      throw new Error(`invalid static README cache for ${repo.slug}`);
    }
  }

  validateCurrentAtom(bodies.get("feed.xml").toString("utf8"), catalog);
  validateChangesAtom(bodies.get("changes.xml").toString("utf8"), catalog);

  return {
    sourceSha: manifest.sourceSha,
    snapshotId: manifest.snapshotId,
    manifestSha256: hash(manifestBytes),
    files: Object.keys(manifest.files).length,
  };
}

export async function probeProduction({
  baseUrl,
  sourceSha = null,
  snapshotId = null,
  deadline = Date.now() + 120_000,
}) {
  if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new Error("production probe deadline exceeded");
  if (!SHA_RE.test(sourceSha ?? "") || !SNAPSHOT_RE.test(snapshotId ?? "")) {
    throw new Error("invalid production probe identity");
  }
  const manifestUrl = withProbe(baseUrl, "deployment-manifest.json", snapshotId);
  const { bytes: manifestBytes } = await fetchBytes(manifestUrl, { deadline });
  const parsed = parseJsonStrict(manifestBytes, "deployment manifest", 1024 * 1024);
  const manifest = validateDeploymentManifest(parsed);
  if (manifest.sourceSha !== sourceSha || manifest.snapshotId !== snapshotId) {
    throw new Error("production manifest identity mismatch");
  }
  return verifyPayload({ baseUrl, manifest, manifestBytes, deadline });
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".xml")) return "application/xml; charset=utf-8";
  if (file.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (file.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

export async function probeArtifactDirectory({ artifactDir, sourceSha = null, snapshotId = null }) {
  const root = path.resolve(artifactDir);
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      const decoded = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      if (!decoded || decoded.includes("\\") || decoded.split("/").some(part => !part || part === "." || part === "..")) {
        response.writeHead(404);
        response.end();
        return;
      }
      const target = path.resolve(root, ...decoded.split("/"));
      if (!target.startsWith(`${root}${path.sep}`)) {
        response.writeHead(404);
        response.end();
        return;
      }
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink()) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": contentType(decoded), "content-length": info.size });
      createReadStream(target).pipe(response);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    return await probeProduction({
      baseUrl: `http://127.0.0.1:${address.port}/`,
      sourceSha,
      snapshotId,
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) throw new Error("invalid arguments");
    const key = argv[index].slice(2);
    if (Object.hasOwn(values, key)) throw new Error("invalid arguments");
    values[key] = argv[index + 1];
  }
  const actual = Object.keys(values).sort().join("\0");
  const validShapes = [
    ["artifact-dir", "snapshot-id", "source-sha"],
    ["base-url", "snapshot-id", "source-sha"],
  ].map(keys => keys.sort().join("\0"));
  if (!validShapes.includes(actual) || Object.values(values).some(value => !value)) throw new Error("invalid arguments");
  return values;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = args["artifact-dir"]
    ? await probeArtifactDirectory({
      artifactDir: args["artifact-dir"],
      sourceSha: args["source-sha"],
      snapshotId: args["snapshot-id"],
    })
    : await probeProduction({
      baseUrl: args["base-url"],
      sourceSha: args["source-sha"],
      snapshotId: args["snapshot-id"],
    });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error?.message || "production probe failed"); process.exitCode = 1; });
}
