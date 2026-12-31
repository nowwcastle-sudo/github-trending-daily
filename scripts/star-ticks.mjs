import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseJsonStrict } from "./build-pages-artifact.mjs";
import { atomicWriteFile } from "./lib/fs-utils.mjs";

const API_BASE = "https://api.github.com";
const DAY_MS = 86_400_000;
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const RETRY_DELAYS_MS = Object.freeze([2000, 8000]);
const UNAVAILABLE_STATUSES = new Set([404, 451]);
const ANCHOR_SOURCES = new Set([
  "github_created_at",
  "github_trending_gain_daily",
  "github_trending_gain_weekly",
  "github_trending_gain_monthly",
]);

const DEFAULT_CATALOG = fileURLToPath(new URL("../data/catalog.json", import.meta.url));
const DEFAULT_ROLLING = fileURLToPath(new URL("../data/star-ticks-rolling.json", import.meta.url));
const DEFAULT_ANCHORS = fileURLToPath(new URL("../data/star-anchors.json", import.meta.url));
const DEFAULT_OUT = fileURLToPath(new URL("../star-history.json", import.meta.url));

export const RATE_LIMIT_RESERVE = 100;
export const TICK_WINDOW_DAYS = 14;
export const MAX_OBSERVED_POINTS = 24;
export const MAX_HISTORY_BYTES = 60 * 1024;
export const MAX_ANCHOR_POINTS = 4;

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function validTime(value) {
  if (typeof value !== "string" || !TIME_RE.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && isoSeconds(parsed) === value;
}

const validStars = value => Number.isSafeInteger(value) && value >= 0;
const isoSeconds = milliseconds => new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");
const lower = slug => slug.toLowerCase();

function assertSlugs(values, label) {
  if (!Array.isArray(values)) throw new Error(`${label} must be an array`);
  const seen = new Set();
  for (const slug of values) {
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new Error(`${label} slug is invalid`);
    if (seen.has(lower(slug))) throw new Error(`${label} slug is duplicated: ${slug}`);
    seen.add(lower(slug));
  }
  return seen;
}

export function validateRollingLedger(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || value.version !== 1
      || !validTime(value.generatedAt)
      || !Number.isSafeInteger(value.windowDays) || value.windowDays < 1
      || !Array.isArray(value.runs)) {
    throw new Error("rolling star-ticks ledger is invalid");
  }
  const runs = [];
  for (const run of value.runs) {
    if (!run || typeof run !== "object" || !validTime(run.at) || typeof run.run_id !== "string" || !run.run_id || !Array.isArray(run.ticks)) {
      throw new Error("rolling star-ticks run is invalid");
    }
    if (runs.length > 0 && runs.at(-1).at >= run.at) {
      throw new Error("rolling star-ticks runs are out of order");
    }
    const ticks = [];
    for (const tick of run.ticks) {
      const unavailable = tick?.unavailable === true;
      if (!tick || typeof tick.slug !== "string" || !SLUG_RE.test(tick.slug)
          || (unavailable ? !exactKeys(tick, ["slug", "unavailable"]) : (!exactKeys(tick, ["slug", "stars"]) || !validStars(tick.stars)))) {
        throw new Error("rolling star-ticks tick entry is invalid");
      }
      ticks.push(unavailable ? { slug: tick.slug, unavailable: true } : { slug: tick.slug, stars: tick.stars });
    }
    runs.push({ at: run.at, run_id: run.run_id, ticks });
  }
  return { version: 1, generatedAt: value.generatedAt, windowDays: value.windowDays, runs };
}

export function pruneRollingRuns(runs, nowIso, windowDays = TICK_WINDOW_DAYS) {
  const cutoffMs = Date.parse(nowIso) - windowDays * DAY_MS;
  return runs.filter(run => Date.parse(run.at) >= cutoffMs);
}

export function downsampleObserved(points, maxPoints = MAX_OBSERVED_POINTS) {
  if (!Array.isArray(points)) return [];
  const sorted = [...points].sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
  if (sorted.length <= maxPoints) return sorted;
  if (maxPoints <= 2) return [sorted[0], sorted.at(-1)].slice(0, maxPoints);

  const first = sorted[0];
  const last = sorted.at(-1);
  const firstMs = Date.parse(first.at);
  const lastMs = Date.parse(last.at);
  const spanMs = Math.max(1, lastMs - firstMs);
  const bucketCount = maxPoints - 2;
  const interior = sorted.slice(1, -1);

  const buckets = Array.from({ length: bucketCount }, () => []);
  for (let idx = 0; idx < interior.length; idx += 1) {
    const point = interior[idx];
    const ratio = lastMs > firstMs
      ? (Date.parse(point.at) - firstMs) / spanMs
      : (idx + 1) / (interior.length + 1);
    const bucketIndex = Math.min(bucketCount - 1, Math.max(0, Math.floor(ratio * bucketCount)));
    buckets[bucketIndex].push(point);
  }

  const picked = [first];
  for (const bucket of buckets) {
    if (bucket.length === 0) continue;
    if (bucket.length === 1) {
      picked.push(bucket[0]);
      continue;
    }
    let best = bucket[0];
    let bestDeviation = -1;
    for (const point of bucket) {
      const t = lastMs > firstMs ? (Date.parse(point.at) - firstMs) / spanMs : 0.5;
      const trendStars = first.stars + (last.stars - first.stars) * t;
      const deviation = Math.abs(point.stars - trendStars);
      if (deviation > bestDeviation) {
        bestDeviation = deviation;
        best = point;
      }
    }
    picked.push(best);
  }
  picked.push(last);
  return picked;
}

function validateAnchors(value) {
  if (!exactKeys(value, ["version", "generatedAt", "anchors", "warnings"]) || value.version !== 1
      || (value.generatedAt !== null && typeof value.generatedAt !== "string")
      || !value.anchors || typeof value.anchors !== "object" || Array.isArray(value.anchors) || !Array.isArray(value.warnings)) {
    throw new Error("star anchors envelope is invalid");
  }
  const byKey = new Map();
  for (const [slug, points] of Object.entries(value.anchors)) {
    if (!SLUG_RE.test(slug) || !Array.isArray(points) || points.length > MAX_ANCHOR_POINTS || byKey.has(lower(slug))) {
      throw new Error("star anchors entry is invalid");
    }
    for (const point of points) {
      if (!exactKeys(point, ["at", "stars", "source"]) || !validTime(point.at) || !validStars(point.stars) || !ANCHOR_SOURCES.has(point.source)) {
        throw new Error("star anchor point is invalid");
      }
    }
    byKey.set(lower(slug), points.map(point => ({ at: point.at, stars: point.stars, source: point.source })));
  }
  return byKey;
}

export function deriveStarHistoryV2({
  published,
  rollingRuns,
  anchors,
  now,
  windowDays = TICK_WINDOW_DAYS,
  maxObservedPoints = MAX_OBSERVED_POINTS,
  maxBytes = MAX_HISTORY_BYTES,
}) {
  assertSlugs(published, "published");
  if (!validTime(now)) throw new Error("now is invalid");
  const anchorsByKey = validateAnchors(anchors);
  const cutoffMs = Date.parse(now) - windowDays * DAY_MS;
  const nowMs = Date.parse(now);

  const rawBySlug = published.map(slug => {
    const key = lower(slug);
    const byAt = new Map();
    for (const run of rollingRuns) {
      const runMs = Date.parse(run.at);
      if (runMs < cutoffMs || runMs > nowMs) continue;
      const tick = run.ticks.find(candidate => lower(candidate.slug) === key && !candidate.unavailable);
      if (tick) byAt.set(run.at, { at: run.at, stars: tick.stars, source: "github_rest" });
    }
    return { slug, key, points: [...byAt.values()] };
  });

  let cap = maxObservedPoints;
  while (true) {
    const repositories = rawBySlug.map(({ slug, key, points }) => {
      const observed = downsampleObserved(points, cap);
      const observedDates = new Set(observed.map(point => point.at.slice(0, 10)));
      const repositoryAnchors = (anchorsByKey.get(key) ?? [])
        .filter(point => !observedDates.has(point.at.slice(0, 10)))
        .sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
      return { slug, anchors: repositoryAnchors, observed };
    });
    const history = { version: 2, generatedAt: now, repositories };
    if (cap <= 4 || Buffer.byteLength(JSON.stringify(history), "utf8") <= maxBytes) {
      return history;
    }
    cap -= 2;
  }
}

function githubHeaders(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "github-trending-daily-star-ticks",
    "x-github-api-version": "2022-11-28",
  };
}

async function observeRepository({ slug, fetchImpl, token, sleep }) {
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    let response;
    try { response = await fetchImpl(`${API_BASE}/repos/${slug}`, { headers: githubHeaders(token) }); } catch { response = null; }
    const status = response?.status ?? 0;
    if (status === 200) {
      const body = await response.json().catch(() => null);
      if (!validStars(body?.stargazers_count)) {
        console.error(`::warning::repository payload is invalid: ${slug}`);
        return null;
      }
      if (typeof body.full_name !== "string" || lower(body.full_name) !== lower(slug)) return { unavailable: true };
      return { stars: body.stargazers_count };
    }
    if (UNAVAILABLE_STATUSES.has(status)) return { unavailable: true };
    if (status === 401) throw new Error("GitHub token was rejected");
    if (attempt < RETRY_DELAYS_MS.length && (status === 0 || status === 403 || status === 429 || status >= 500)) {
      await sleep(RETRY_DELAYS_MS[attempt]);
      continue;
    }
    return null;
  }
  return null;
}

async function readRollingOrEmpty(rollingPath, fallbackAt) {
  try {
    const bytes = await readFile(rollingPath);
    return validateRollingLedger(parseJsonStrict(bytes, "rolling star-ticks JSON", 16 * 1024 * 1024));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { version: 1, generatedAt: fallbackAt, windowDays: TICK_WINDOW_DAYS, runs: [] };
    }
    throw error;
  }
}

export async function collectRollingStarTicks({
  published,
  rollingPath = DEFAULT_ROLLING,
  fetchImpl = globalThis.fetch,
  token,
  runId,
  now = Date.now,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  windowDays = TICK_WINDOW_DAYS,
}) {
  assertSlugs(published, "published");
  if (typeof token !== "string" || !token) throw new Error("GitHub token is missing");
  if (typeof runId !== "string" || !runId) throw new Error("run id is missing");
  const at = isoSeconds(now());

  const rateResponse = await fetchImpl(`${API_BASE}/rate_limit`, { headers: githubHeaders(token) });
  if (rateResponse?.status !== 200) throw new Error("rate limit request failed");
  const remaining = (await rateResponse.json())?.resources?.core?.remaining;
  if (!Number.isSafeInteger(remaining)) throw new Error("rate limit payload is invalid");
  if (remaining < RATE_LIMIT_RESERVE) return { skipped: true, remaining, reserve: RATE_LIMIT_RESERVE };

  const existing = await readRollingOrEmpty(rollingPath, at);
  if (existing.runs.length > 0 && existing.runs.at(-1).at >= at) {
    throw new Error("rolling star-ticks ledger already contains a later run");
  }

  const counts = { observed: 0, unavailable: 0, failed: 0 };
  const ticks = [];
  for (const slug of published) {
    const result = await observeRepository({ slug, fetchImpl, token, sleep });
    if (result === null) {
      counts.failed += 1;
      continue;
    }
    if (result.unavailable) {
      counts.unavailable += 1;
      ticks.push({ slug, unavailable: true });
    } else {
      counts.observed += 1;
      ticks.push({ slug, stars: result.stars });
    }
  }

  const runs = pruneRollingRuns([...existing.runs, { at, run_id: runId, ticks }], at, windowDays);
  const nextLedger = { version: 1, generatedAt: at, windowDays, runs };
  await atomicWriteFile(rollingPath, JSON.stringify(nextLedger));
  return { skipped: false, totalRepos: published.length, ...counts, runs: runs.length };
}

export async function recordStarTicksFromCatalog({
  catalogPath = DEFAULT_CATALOG,
  publishedDoc = null,
  rollingPath = DEFAULT_ROLLING,
  runId,
  windowDays = TICK_WINDOW_DAYS,
} = {}) {
  if (typeof runId !== "string" || !runId) throw new Error("run id is missing");
  const doc = publishedDoc ?? parseJsonStrict(await readFile(catalogPath), "published JSON");
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Array.isArray(doc.repos)) {
    throw new Error("published JSON repos are invalid");
  }
  assertSlugs(doc.repos.map(repo => repo?.slug), "published");
  for (const repo of doc.repos) {
    if (!validStars(repo?.stars)) {
      throw new Error("published JSON repository stars are invalid");
    }
  }
  const parsedAt = typeof doc.generatedAt === "string" ? Date.parse(doc.generatedAt) : Number.NaN;
  if (!Number.isFinite(parsedAt)) {
    throw new Error("published JSON generatedAt is invalid");
  }
  const at = isoSeconds(parsedAt);
  const existing = await readRollingOrEmpty(rollingPath, at);
  if (existing.runs.length > 0 && at <= existing.runs.at(-1).at) {
    return {
      skipped: true,
      reason: "timestamp_not_newer",
      at,
      latestAt: existing.runs.at(-1).at,
    };
  }
  const ticks = doc.repos.map(repo => ({ slug: repo.slug, stars: repo.stars }));
  const runs = pruneRollingRuns([...existing.runs, { at, run_id: runId, ticks }], at, windowDays);
  const nextLedger = { version: 1, generatedAt: at, windowDays, runs };
  await atomicWriteFile(rollingPath, JSON.stringify(nextLedger));
  return { skipped: false, totalRepos: doc.repos.length, observed: ticks.length, runs: runs.length, at };
}

function publishedSlugs(bytes) {
  const doc = parseJsonStrict(bytes, "published JSON");
  if (!Array.isArray(doc?.repos)) throw new Error("published JSON repos are invalid");
  const slugs = doc.repos.map(repo => repo?.slug);
  assertSlugs(slugs, "published");
  return slugs;
}

function parseOptionalArgs(argv, defaults) {
  const values = { ...defaults };
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) throw new Error("invalid arguments");
    values[argv[index].slice(2)] = argv[index + 1];
  }
  return values;
}

export async function runStarTicksCli(argv, { environment = process.env, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const [command, ...rest] = argv;
  if (command === "collect") {
    const args = parseOptionalArgs(rest, {
      "token-env": "GITHUB_TOKEN",
      published: DEFAULT_CATALOG,
      rolling: DEFAULT_ROLLING,
      "run-id": environment.GITHUB_RUN_ID || `local-${now()}`,
    });
    const token = environment[args["token-env"]];
    if (typeof token !== "string" || !token) throw new Error(`environment variable ${args["token-env"]} is empty`);
    return collectRollingStarTicks({
      published: publishedSlugs(await readFile(path.resolve(args.published))),
      rollingPath: path.resolve(args.rolling),
      fetchImpl,
      token,
      runId: args["run-id"],
      now,
    });
  }
  if (command === "record") {
    const args = parseOptionalArgs(rest, {
      published: DEFAULT_CATALOG,
      rolling: DEFAULT_ROLLING,
      "run-id": environment.GITHUB_RUN_ID || `local-${now()}`,
    });
    return recordStarTicksFromCatalog({
      catalogPath: path.resolve(args.published),
      rollingPath: path.resolve(args.rolling),
      runId: args["run-id"],
    });
  }
  if (command === "derive") {
    const args = parseOptionalArgs(rest, {
      published: DEFAULT_CATALOG,
      rolling: DEFAULT_ROLLING,
      anchors: DEFAULT_ANCHORS,
      out: DEFAULT_OUT,
    });
    const nowIso = isoSeconds(now());
    const rolling = await readRollingOrEmpty(path.resolve(args.rolling), nowIso);
    let anchors;
    try {
      anchors = parseJsonStrict(await readFile(path.resolve(args.anchors)), "star anchors JSON");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      anchors = { version: 1, generatedAt: nowIso, anchors: {}, warnings: [] };
    }
    const history = deriveStarHistoryV2({
      published: publishedSlugs(await readFile(path.resolve(args.published))),
      rollingRuns: rolling.runs,
      anchors,
      now: nowIso,
    });
    await atomicWriteFile(path.resolve(args.out), JSON.stringify(history));
    return {
      repositories: history.repositories.length,
      observed: history.repositories.reduce((sum, repo) => sum + repo.observed.length, 0),
    };
  }
  throw new Error("usage: star-ticks.mjs collect|record|derive [options]");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runStarTicksCli(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error?.message || "star ticks failed"); process.exitCode = 1; });
}
