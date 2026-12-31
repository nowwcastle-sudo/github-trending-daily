import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { FIELD_TAG_IDS, FORM_TAG_IDS, TAG_RULE_VERSION } from "./classification-judgments.mjs";
import { slugToFile } from "./lib/fs-utils.mjs";

const SHA_RE = /^[a-f0-9]{40}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SNAPSHOT_RE = /^[0-9]{14}-[a-f0-9]{16}$/;
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LOCALES = Object.freeze(["en", "ko", "zh-CN", "es", "ja"]);

export const MAX_DEPLOYMENT_FILES = 250;

export const STATIC_PUBLIC_PATHS = Object.freeze([
  "changes.xml",
  "data/catalog.json",
  "data/latest.json",
  "feed.xml",
  "firebase-config.json",
  "index.html",
  "llms-full.txt",
  "llms.txt",
  "og-image.png",
  "robots.txt",
  "sitemap.xml",
  "star-history.json",
  "styles.css",
]);

export const EXCLUDED_INTERNAL_PATHS = Object.freeze([
  "data/enrichment-cache.json",
  "data/membership-history.json",
  "data/star-anchors.json",
  "data/star-ticks-rolling.json",
]);

export const REQUIRED_PUBLIC_SRC_MODULES = Object.freeze([
  "src/app.bundle.js",
  "src/app.js",
  "src/auth-lifecycle.js",
  "src/export.js",
  "src/favorite-sync.js",
  "src/favorites.js",
  "src/firebase-client.js",
  "src/readme-markdown.js",
  "src/theme-init.js",
  "src/ui-motion.js",
]);

export function parseJsonStrict(input, label = "JSON", maxBytes = 16 * 1024 * 1024) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length === 0 || bytes.length > maxBytes) throw new Error(`${label} size is invalid`);
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new Error(`${label} is not valid UTF-8`); }
  let index = 0;
  const whitespace = () => { while ([" ", "\t", "\r", "\n"].includes(text[index])) index += 1; };
  const string = () => {
    if (text[index] !== '"') throw new Error(`${label} is invalid`);
    const start = index++;
    while (index < text.length) {
      if (text[index] === "\\") { index += 2; continue; }
      if (text[index] === '"') {
        index += 1;
        try { return JSON.parse(text.slice(start, index)); } catch { throw new Error(`${label} is invalid`); }
      }
      if (text.charCodeAt(index) < 0x20) throw new Error(`${label} is invalid`);
      index += 1;
    }
    throw new Error(`${label} is invalid`);
  };
  const value = () => {
    whitespace();
    if (text[index] === "{") {
      index += 1; whitespace();
      const result = {};
      const keys = new Set();
      if (text[index] === "}") { index += 1; return result; }
      while (true) {
        whitespace(); const key = string();
        if (keys.has(key)) throw new Error(`${label} contains a duplicate key`);
        keys.add(key); whitespace();
        if (text[index++] !== ":") throw new Error(`${label} is invalid`);
        Object.defineProperty(result, key, { value: value(), enumerable: true, configurable: true, writable: true });
        whitespace();
        if (text[index] === "}") { index += 1; return result; }
        if (text[index++] !== ",") throw new Error(`${label} is invalid`);
      }
    }
    if (text[index] === "[") {
      index += 1; whitespace();
      const result = [];
      if (text[index] === "]") { index += 1; return result; }
      while (true) {
        result.push(value()); whitespace();
        if (text[index] === "]") { index += 1; return result; }
        if (text[index++] !== ",") throw new Error(`${label} is invalid`);
      }
    }
    if (text[index] === '"') return string();
    for (const [literal, parsed] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(literal, index)) { index += literal.length; return parsed; }
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index))?.[0];
    if (!number) throw new Error(`${label} is invalid`);
    index += number.length;
    const parsed = Number(number);
    if (!Number.isFinite(parsed)) throw new Error(`${label} is invalid`);
    return parsed;
  };
  const result = value(); whitespace();
  if (index !== text.length) throw new Error(`${label} is invalid`);
  return result;
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function hasCanonicalTags(value, allowed, { field = false } = {}) {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string") || new Set(value).size !== value.length) return false;
  if (field && value.length === 1 && value[0] === "unclassified") return true;
  if (field && (value.length === 0 || value.includes("unclassified"))) return false;
  return value.every((item, index) => allowed.includes(item)
    && (index === 0 || allowed.indexOf(value[index - 1]) < allowed.indexOf(item)));
}

export function validateCatalogDocument(catalog) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)
      || catalog.version !== 1
      || !SNAPSHOT_RE.test(catalog.snapshotId ?? "")
      || typeof catalog.generatedAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}$/.test(catalog.statsDate ?? "")
      || !Array.isArray(catalog.exited)
      || !Array.isArray(catalog.repos)
      || catalog.repos.length === 0 || catalog.repos.length > 75) {
    throw new Error("invalid catalog document");
  }
  const seen = new Set();
  for (const repo of catalog.repos) {
    if (!repo || typeof repo !== "object" || !SLUG_RE.test(repo.slug ?? "")) {
      throw new Error("invalid catalog repository");
    }
    const key = repo.slug.toLowerCase();
    if (seen.has(key)) throw new Error("duplicate catalog repository");
    seen.add(key);
    if (Object.hasOwn(repo, "detail") || Object.hasOwn(repo, "summary") || Object.hasOwn(repo, "summaries")
        || Object.hasOwn(repo, "readme_path") || Object.hasOwn(repo, "readme_blob_sha") || Object.hasOwn(repo, "readme_content_sha256")) {
      throw new Error(`catalog repository ${repo.slug} carries prohibited bloat fields`);
    }
    if (repo.tag_rule_version !== TAG_RULE_VERSION
        || !hasCanonicalTags(repo.field_tags, FIELD_TAG_IDS, { field: true })
        || !hasCanonicalTags(repo.form_tags, FORM_TAG_IDS)) {
      throw new Error(`catalog repository ${repo.slug} classification is invalid`);
    }
  }
  return catalog;
}

function safeTarget(root, relative) {
  if (relative.includes("\\") || path.posix.isAbsolute(relative) || relative.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("artifact path escape");
  }
  const target = path.resolve(root, ...relative.split("/"));
  const prefix = `${path.resolve(root)}${path.sep}`;
  if (!target.startsWith(prefix)) throw new Error("artifact path escape");
  return target;
}

async function readRegularFile(root, relative) {
  const target = safeTarget(root, relative);
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`artifact input is not a regular file: ${relative}`);
  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
  if (!realTarget.startsWith(`${realRoot}${path.sep}`)) throw new Error(`artifact path escape: ${relative}`);
  return readFile(target);
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function listSrcModules(sourceRoot) {
  const srcDir = path.join(sourceRoot, "src");
  const entries = await readdir(srcDir, { withFileTypes: true });
  const modules = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".js")) continue;
    const relative = `src/${entry.name}`;
    const info = await lstat(path.join(srcDir, entry.name));
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`src module is not a regular file: ${relative}`);
    modules.push(relative);
  }
  if (modules.length === 0) throw new Error("src/ contains no JavaScript modules");
  return modules.sort();
}

export async function collectPublicArtifactPaths(sourceRoot, catalog) {
  const validated = validateCatalogDocument(catalog);
  const srcModules = await listSrcModules(sourceRoot);
  const srcSet = new Set(srcModules);
  for (const requiredModule of REQUIRED_PUBLIC_SRC_MODULES) {
    if (!srcSet.has(requiredModule)) {
      throw new Error(`missing required public src module: ${requiredModule}`);
    }
  }
  const paths = new Set([
    ...STATIC_PUBLIC_PATHS,
    ...srcModules,
    ...LOCALES.map(locale => `data/i18n/${locale}.json`),
    ...LOCALES.map(locale => `data/summaries/${locale}.json`),
  ]);

  for (const repo of validated.repos) {
    const readmeRelative = `data/readmes/${slugToFile(repo.slug)}`;
    try {
      await readRegularFile(sourceRoot, readmeRelative);
      paths.add(readmeRelative);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  for (const excluded of EXCLUDED_INTERNAL_PATHS) {
    if (paths.has(excluded)) throw new Error(`internal path leaked into allowlist: ${excluded}`);
  }

  const sorted = [...paths].sort();
  if (new Set(sorted.map(value => value.toLowerCase())).size !== sorted.length) {
    throw new Error("artifact contains duplicate case-fold path");
  }
  return sorted;
}

export function validateDeploymentManifest(value) {
  const keys = ["version", "sourceSha", "snapshotId", "files"];
  if (!exactKeys(value, keys) || value.version !== 1
      || typeof value.sourceSha !== "string" || !SHA_RE.test(value.sourceSha)
      || typeof value.snapshotId !== "string" || !SNAPSHOT_RE.test(value.snapshotId)
      || !value.files || typeof value.files !== "object" || Array.isArray(value.files)) {
    throw new Error("invalid deployment manifest");
  }
  const paths = Object.keys(value.files);
  if (paths.length === 0 || paths.length > MAX_DEPLOYMENT_FILES
      || new Set(paths.map(file => file.toLowerCase())).size !== paths.length
      || paths.some(file => typeof value.files[file] !== "string" || !SHA256_RE.test(value.files[file]))) {
    throw new Error("invalid deployment manifest");
  }
  for (const file of paths) {
    if (EXCLUDED_INTERNAL_PATHS.includes(file)) throw new Error(`excluded internal path in manifest: ${file}`);
    safeTarget("/artifact-root", file);
  }
  return value;
}

export function inspectProductionState({ httpStatus, manifestBytes, fallbackSourceSha }) {
  if (!SHA_RE.test(fallbackSourceSha ?? "")) throw new Error("invalid fallback source SHA");
  if (httpStatus === "404") {
    return { manifestStatus: "verified_404", manifestSha256: null, version: 0, sourceSha: fallbackSourceSha, snapshotId: null };
  }
  if (httpStatus !== "200") throw new Error("production manifest HTTP status is invalid");
  const parsed = parseJsonStrict(manifestBytes, "production deployment manifest", 1024 * 1024);
  const manifest = validateDeploymentManifest(parsed);
  return {
    manifestStatus: "verified_v1",
    manifestSha256: hash(Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes)),
    version: manifest.version,
    sourceSha: manifest.sourceSha,
    snapshotId: manifest.snapshotId,
  };
}

export async function buildPagesArtifact({ sourceRoot, outDir, sourceSha, snapshotId = null }) {
  if (!SHA_RE.test(sourceSha)) throw new Error("invalid artifact source SHA");
  const catalog = parseJsonStrict(await readRegularFile(sourceRoot, "data/catalog.json"), "catalog JSON");
  validateCatalogDocument(catalog);
  const resolvedSnapshotId = snapshotId ?? catalog.snapshotId;
  if (!SNAPSHOT_RE.test(resolvedSnapshotId) || resolvedSnapshotId !== catalog.snapshotId) {
    throw new Error("artifact snapshotId does not match data/catalog.json");
  }
  const paths = await collectPublicArtifactPaths(sourceRoot, catalog);

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const files = {};
  for (const relative of paths) {
    const bytes = await readRegularFile(sourceRoot, relative);
    const destination = safeTarget(outDir, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(safeTarget(sourceRoot, relative), destination);
    files[relative] = hash(bytes);
  }
  const manifest = { version: 1, sourceSha, snapshotId: resolvedSnapshotId, files };
  validateDeploymentManifest(manifest);
  await writeFile(path.join(outDir, "deployment-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined) throw new Error("invalid arguments");
    const key = name.slice(2);
    if (Object.hasOwn(values, key)) throw new Error("invalid arguments");
    values[key] = value;
  }
  if (values["inspect-manifest"] !== undefined) {
    const expected = ["fallback-source-sha", "http-status", "inspect-manifest"];
    if (Object.keys(values).sort().join("\0") !== expected.join("\0")) throw new Error("invalid arguments");
    return values;
  }
  if (!values.out || !values.source || !values["source-sha"]) {
    throw new Error("usage: build-pages-artifact.mjs --source DIR --out DIR --source-sha SHA [--snapshot-id ID]");
  }
  return values;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args["inspect-manifest"] !== undefined) {
    const state = inspectProductionState({
      httpStatus: args["http-status"],
      manifestBytes: await readFile(path.resolve(args["inspect-manifest"])),
      fallbackSourceSha: args["fallback-source-sha"],
    });
    console.log(JSON.stringify(state));
    return;
  }
  const manifest = await buildPagesArtifact({
    sourceRoot: path.resolve(args.source),
    outDir: path.resolve(args.out),
    sourceSha: args["source-sha"],
    snapshotId: args["snapshot-id"] ?? null,
  });
  console.log(JSON.stringify({ version: manifest.version, snapshotId: manifest.snapshotId, files: Object.keys(manifest.files).length }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error?.message || "artifact build failed"); process.exitCode = 1; });
}
