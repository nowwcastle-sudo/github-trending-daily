import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseJsonStrict } from "./build-pages-artifact.mjs";
import { atomicWriteFile } from "./lib/fs-utils.mjs";

const DAY_MS = 86_400_000;
const CREATED_WINDOW_DAYS = 30;
const PERIODS = Object.freeze([["daily", 1], ["weekly", 7], ["monthly", 30]]);
const DEFAULT_CATALOG = fileURLToPath(new URL("../data/catalog.json", import.meta.url));
const DEFAULT_OUT = fileURLToPath(new URL("../data/star-anchors.json", import.meta.url));

const seconds = milliseconds => new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");

function parseTime(value) {
  const milliseconds = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function validGain(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

export function factsFromCatalog(catalog) {
  if (!catalog || typeof catalog !== "object" || !Array.isArray(catalog.repos)) {
    throw new Error("catalog document is invalid");
  }
  return {
    observedAtUtc: catalog.generatedAt,
    repositories: catalog.repos.map(repo => ({
      slug: repo.slug,
      display_slug: repo.name,
      stars: repo.stars,
      gain_daily: repo.stars_daily ?? null,
      gain_weekly: repo.stars_weekly ?? null,
      gain_monthly: repo.stars_monthly ?? null,
      created_at: repo.created_at ?? null,
    })),
  };
}

export function deriveStarAnchors(facts) {
  const observedMs = parseTime(facts?.observedAtUtc);
  if (observedMs === null) throw new Error("frozen facts observedAtUtc is invalid");
  if (!Array.isArray(facts.repositories)) throw new Error("frozen facts repositories are invalid");
  const anchors = {};
  const warnings = [];
  const seen = new Set();
  for (const repository of facts.repositories) {
    const slug = repository?.slug;
    if (typeof slug !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) throw new Error("repository slug is invalid");
    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error(`duplicate repository: ${slug}`);
    seen.add(key);
    if (!Number.isSafeInteger(repository.stars) || repository.stars < 0) throw new Error(`repository stars are invalid: ${slug}`);
    const hasCreatedAt = repository.created_at !== undefined && repository.created_at !== null;
    const createdMs = hasCreatedAt ? parseTime(repository.created_at) : null;
    if (hasCreatedAt && createdMs === null) throw new Error(`repository created_at is invalid: ${slug}`);
    const kept = [];
    let ceiling = repository.stars;
    for (const [period, days] of PERIODS) {
      const gain = repository[`gain_${period}`];
      if (!validGain(gain)) throw new Error(`repository gain_${period} is invalid: ${slug}`);
      if (gain === null) continue;
      const source = `github_trending_gain_${period}`;
      const at = observedMs - days * DAY_MS;
      const stars = repository.stars - gain;
      if (stars < 0) { warnings.push({ slug, code: "negative", source }); continue; }
      if (createdMs !== null && at < createdMs) { warnings.push({ slug, code: "before_created", source }); continue; }
      if (stars > ceiling) { warnings.push({ slug, code: "non_monotonic", source }); continue; }
      ceiling = stars;
      kept.push({ at: seconds(at), stars, source });
    }
    if (createdMs !== null && observedMs - createdMs <= CREATED_WINDOW_DAYS * DAY_MS && createdMs < observedMs) {
      kept.push({ at: seconds(createdMs), stars: 0, source: "github_created_at" });
    }
    kept.sort((left, right) => left.at.localeCompare(right.at));
    anchors[slug] = kept;
  }
  return { version: 1, generatedAt: facts.observedAtUtc, anchors, warnings };
}

export async function runDeriveStarAnchorsCli({
  factsPath = DEFAULT_CATALOG,
  outPath = DEFAULT_OUT,
  parse = bytes => parseJsonStrict(bytes, "facts JSON"),
} = {}) {
  const payload = parse(await readFile(factsPath));
  const facts = Array.isArray(payload?.repos) ? factsFromCatalog(payload) : payload;
  const result = deriveStarAnchors(facts);
  await atomicWriteFile(outPath, `${JSON.stringify(result)}\n`);
  return { repositories: Object.keys(result.anchors).length, warnings: result.warnings.length };
}

function parseArgs(argv) {
  if (argv.length === 0) {
    return { factsPath: DEFAULT_CATALOG, outPath: DEFAULT_OUT };
  }
  if (argv.length !== 4 || !["--facts", "--catalog"].includes(argv[0]) || argv[2] !== "--out" || !argv[1] || !argv[3]) {
    throw new Error("usage: derive-star-anchors.mjs [--facts FILE | --catalog FILE --out FILE]");
  }
  return { factsPath: path.resolve(argv[1]), outPath: path.resolve(argv[3]) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runDeriveStarAnchorsCli(parseArgs(process.argv.slice(2)))
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error?.message || "star anchor derivation failed"); process.exitCode = 1; });
}
