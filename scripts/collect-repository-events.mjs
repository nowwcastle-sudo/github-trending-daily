import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseJsonStrict } from "./build-pages-artifact.mjs";
import { inferReadmeLocale, isReadmeVariantSet } from "./readme-variants.mjs";

export const MAX_FROZEN_FACTS_BYTES = 320 * 1024 * 1024;

export const EVENT_LIMITS = Object.freeze({
  maxRepositories: 75,
  // Raised 20 -> 40 on 2026-11-25: yetone/magpie lists 34 pages and stopped the
  // 2026-11-24 full refresh. Partial inventories stay forbidden (the schema
  // cannot mark them), so the cap still fails closed. The whole-run budget
  // (maxLogicalRequests, eventWindowMs) is unchanged and still bounds requests.
  maxReleasePages: 40,
  // 80 pages x 100 commits. A fast-forward beyond this window is a fail-closed
  // "Commit continuity gap" for the whole refresh; 20 pages blocked the
  // 2026-09-05 refresh when NousResearch/hermes-agent advanced 4,384 commits
  // in two days. The schema's head_transition enum cannot record a truncated
  // window, so the window itself must stay ahead of the hottest repository.
  maxCommitPages: 80,
  maxContinuityDiagnostics: 2,
  maxLogicalRequests: 3600,
  maxAttempts: 4500,
  requestTimeoutMs: 30_000,
  // Five attempts, 75s of total backoff. GitHub's gateway sheds load on slow
  // listings for seconds at a time; 3 attempts inside 10s rode out too little
  // of that. Bounds that must keep holding:
  //   - admitSleep(45_000) needs 45+30+5 = 80s of the 900s eventWindowMs, so a
  //     request that starts too late loses the long tail instead of the window.
  //   - one request costs at most 5 x 30s timeout + 75s sleep = 225s.
  //   - maxAttempts - maxLogicalRequests = 900 spare attempts, and a fully
  //     retrying request spends 4 of them, so 225 such requests stay inside the
  //     cap - far more than the 15-minute deadline itself allows.
  // This buys nothing against a deterministic 5xx: a listing that is simply too
  // large to serve fails closed at attempt 5 exactly as it did at attempt 3.
  retryDelaysMs: Object.freeze([2000, 8000, 20000, 45000]),
  eventAdmissionReserveMs: 5000,
  eventWindowMs: 15 * 60_000,
});

// One broken repository is skipped for this run only (nothing is persisted, so the next run
// re-evaluates it). A run fails as a whole only for systemic faults: rejected credentials,
// rate limit, exhausted event budget, integrity checks, or more than maxRatio of the
// candidates failing at once. Observed history: one bad repository per incident (8 incidents
// 2026-09-05..2026-12-24), so a quarter of a 10-75 candidate set means the source is broken.
export const QUARANTINE_LIMITS = Object.freeze({
  maxRatio: 0.25,
  // A third of the 15-minute event window: one slow repository cannot spend everyone's time.
  repositoryWindowMs: 5 * 60_000,
});

export class SystemicError extends Error {}

export function assertSystemicResponse(response) {
  const { status } = response ?? {};
  const limited = status === 403
    && (response.headers?.get("x-ratelimit-remaining") === "0" || response.headers?.get("retry-after") != null);
  if (status === 401 || status === 429 || limited) {
    throw new SystemicError(`GitHub ${status === 401 ? "rejected the token" : "rate limit reached"} (status ${status})`);
  }
}

export function assertQuarantineWithinLimits(failures, total) {
  if (failures.length <= total * QUARANTINE_LIMITS.maxRatio) return;
  throw new SystemicError(`Repository quarantine limit exceeded (${failures.length} of ${total}, max ratio ${QUARANTINE_LIMITS.maxRatio}): ${failures[0].reason}`);
}

// Removes repositories and closes the holes: the recorder requires gapless ranks per snapshot.
export function dropRepositories(repositories, slugs, cause) {
  const dropped = new Set([...slugs].map(slug => slug.toLowerCase()));
  const admitted = repositories.filter(repo => !dropped.has(repo.slug.toLowerCase())).map(repo => structuredClone(repo));
  if (admitted.length < 10) throw new SystemicError(`Trending union size ${admitted.length} is below 10 after quarantine: ${cause}`);
  for (const period of ["daily", "weekly", "monthly"]) {
    const key = `rank_${period}`;
    admitted.filter(repo => Number.isInteger(repo[key])).sort((a, b) => a[key] - b[key]).forEach((repo, index) => {
      repo[key] = index + 1;
      const trending = repo.provenance?.trending?.[period];
      if (trending) {
        trending.rank = index + 1;
        trending.fact_sha256 = hashCanonicalJson({ rank: index + 1, gain: trending.gain, language_color: trending.language_color });
      }
    });
  }
  admitted.forEach((repo, index) => { repo.display_rank = index + 1; });
  return admitted;
}

export function reportQuarantine(stage, entries, outputPath) {
  if (!entries.length) return;
  const lines = entries.map(({ slug, action, reason }) => `${action} ${slug} at ${stage}: ${String(reason).replace(/[\r\n|]+/g, " ").slice(0, 300)}`);
  for (const line of lines) process.stderr.write(`::warning::${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map(line => `- ${line}`).join("\n")}\n`);
  if (outputPath) writeFileSync(outputPath, `${JSON.stringify({ stage, entries })}\n`);
}

const SHA = /^[a-f0-9]{40}$/;
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const collectionContexts = new WeakSet();
const RETRYABLE_RESPONSE_BODY = Symbol("retryable-response-body");

const defaultSleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const stableJson = value => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
};
export const hashCanonicalJson = value => createHash("sha256").update(stableJson(value)).digest("hex");
const canonicalHash = hashCanonicalJson;
// 2026-09-02: OSS Insight declared its event-derived stargazer counts
// severely degraded since 2026-05-01 (median 14.5x undercount on the active
// set). Historical estimate collection is discontinued; only exact daily
// observations are published. The receipt keeps the envelope contract intact.
export const OSS_ESTIMATE_DISCONTINUATION = Object.freeze({
  provider: "ossinsight_api",
  status: "discontinued",
  decidedOn: "2026-09-02",
  severelyDegradedSince: "2026-05-01",
  reason: "OSS Insight data_quality: github_event_derived stargazer counts are lower bounds since 2025-05-23 and severely degraded since 2026-05-01",
});
export const OSS_ESTIMATE_DISCONTINUATION_SHA256 = canonicalHash(OSS_ESTIMATE_DISCONTINUATION);
const exactKeys = (value, keys) => value && !Array.isArray(value) && Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
const validTime = (value, nullable = false) => nullable && value === null || (typeof value === "string" && ISO.test(value) && new Date(value).toISOString() === value.replace(/Z$/, ".000Z"));
const normalizeSlug = slug => {
  if (typeof slug !== "string" || !SLUG.test(slug)) throw new Error(`Invalid repository slug: ${slug}`);
  return slug;
};
const repoPath = slug => `/repos/${slug.split("/").map(encodeURIComponent).join("/")}`;
// Network/parser details can contain upstream bodies or credentials. Event
// errors deliberately keep only an allowlisted operation label and status.
const eventError = message => new Error(message);

function createEventBudget({ now = Date.now, originEpochMs, initialState = null, onUpdate = () => {} } = {}) {
  if (typeof now !== "function") throw new Error("Event clock must be a function");
  const origin = initialState?.originEpochMs ?? originEpochMs ?? now();
  if (!Number.isSafeInteger(origin)) throw new Error("Event origin must be an integer epoch");
  const deadline = origin + EVENT_LIMITS.eventWindowMs;
  let logical = initialState?.logicalRequests ?? 0;
  let attempts = initialState?.httpAttempts ?? 0;
  let lastNow = initialState?.lastObservedEpochMs ?? origin;
  if (![logical, attempts, lastNow].every(Number.isSafeInteger) || logical < 0 || attempts < 0 || lastNow < origin
      || initialState && initialState.eventDeadlineEpochMs !== deadline) {
    throw new Error("Persisted event budget is invalid");
  }
  const state = () => ({
    version: 1,
    originEpochMs: origin,
    eventDeadlineEpochMs: deadline,
    logicalRequests: logical,
    httpAttempts: attempts,
    lastObservedEpochMs: lastNow,
  });
  const persist = () => onUpdate(state());
  const remaining = () => {
    const current = now();
    if (!Number.isSafeInteger(current) || current < lastNow) throw new SystemicError("Event clock regressed");
    lastNow = current;
    persist();
    return deadline - current;
  };
  return Object.freeze({
    admitLogical() {
      if (logical >= EVENT_LIMITS.maxLogicalRequests) throw new SystemicError("Event logical request cap exceeded");
      logical += 1;
      persist();
    },
    admitAttempt() {
      if (attempts >= EVENT_LIMITS.maxAttempts) throw new SystemicError("Event HTTP attempt cap exceeded");
      if (remaining() < EVENT_LIMITS.requestTimeoutMs + EVENT_LIMITS.eventAdmissionReserveMs) {
      throw new SystemicError("Event deadline has insufficient request reserve");
      }
      attempts += 1;
      persist();
    },
    admitSleep(delay) {
      if (remaining() < delay + EVENT_LIMITS.requestTimeoutMs + EVENT_LIMITS.eventAdmissionReserveMs) {
        throw new SystemicError("Event deadline has insufficient retry reserve");
      }
    },
    receipt() { return Object.freeze({ logicalRequests: logical, httpAttempts: attempts, originEpochMs: origin, eventDeadlineEpochMs: deadline }); },
  });
}

// The workflow creates this once before checkout. Task 1's canonical-fact
// client and this module both accept its `budget`; neither gets a mutable
// deadline or numeric cap override.
export function createEventCollectionContext({ originEpochMs, now = Date.now } = {}) {
  if (!Number.isSafeInteger(originEpochMs)) throw new Error("Event collection origin must be an integer epoch");
  const context = Object.freeze({ budget: createEventBudget({ originEpochMs, now }) });
  collectionContexts.add(context);
  return context;
}

export const isEventCollectionContext = value => collectionContexts.has(value);

function validateBudgetState(value) {
  if (!exactKeys(value, ["version", "originEpochMs", "eventDeadlineEpochMs", "logicalRequests", "httpAttempts", "lastObservedEpochMs"])
      || value.version !== 1
      || [value.originEpochMs, value.eventDeadlineEpochMs, value.logicalRequests, value.httpAttempts, value.lastObservedEpochMs]
        .some(number => !Number.isSafeInteger(number) || number < 0)
      || value.eventDeadlineEpochMs !== value.originEpochMs + EVENT_LIMITS.eventWindowMs
      || value.lastObservedEpochMs < value.originEpochMs
      || value.logicalRequests > EVENT_LIMITS.maxLogicalRequests
      || value.httpAttempts > EVENT_LIMITS.maxAttempts) {
    throw new Error("Persisted event budget is invalid");
  }
  return value;
}

function persistBudgetState(statePath, value) {
  const target = path.resolve(statePath);
  mkdirSync(path.dirname(target), { recursive: true });
  const pending = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(pending, `${JSON.stringify(validateBudgetState(value))}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(pending, target);
  } finally {
    rmSync(pending, { force: true });
  }
}

export function createPersistentEventCollectionContext({ statePath, originEpochMs, now = Date.now, create = false } = {}) {
  if (typeof statePath !== "string" || !statePath) throw new Error("Persisted event budget path is required");
  const exists = existsSync(statePath);
  if (create === exists) throw new Error(create ? "Persisted event budget already exists" : "Persisted event budget is missing");
  let initialState = null;
  if (exists) {
    initialState = validateBudgetState(parseJsonStrict(readFileSync(statePath), "event budget state", 64 * 1024));
    if (originEpochMs !== undefined && originEpochMs !== initialState.originEpochMs) throw new Error("Persisted event budget origin changed");
  } else if (!Number.isSafeInteger(originEpochMs)) {
    throw new Error("Persisted event budget origin is required");
  }
  const budget = createEventBudget({
    now,
    originEpochMs,
    initialState,
    onUpdate: value => persistBudgetState(statePath, value),
  });
  if (!exists) persistBudgetState(statePath, {
    version: 1,
    originEpochMs,
    eventDeadlineEpochMs: originEpochMs + EVENT_LIMITS.eventWindowMs,
    logicalRequests: 0,
    httpAttempts: 0,
    lastObservedEpochMs: originEpochMs,
  });
  const context = Object.freeze({ budget });
  collectionContexts.add(context);
  return context;
}

function retryableStatus(status) { return status === 429 || status >= 500; }
// Transient transport failures only. Every label below is a fixed constant:
// upstream text is never copied into an error. Deterministic failures (a
// redirect under `redirect: "error"`, TLS/certificate faults, unknown codes)
// stay non-retryable and fail closed.
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
function networkErrorClass(error) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return { label: "timeout", retryable: true };
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code)) return { label: code, retryable: true };
  return { label: error instanceof TypeError ? "network-unclassified" : "unclassified", retryable: false };
}
function retryableError(error) { return networkErrorClass(error).retryable; }
// Public repository path only (slug is regex-validated); no query, branch, or header data.
function requestTarget(url) {
  try {
    const parsed = new URL(url);
    const [, repos, owner, repo] = parsed.pathname.split("/");
    const page = parsed.searchParams.get("page");
    return repos === "repos" && SLUG.test(`${owner}/${repo}`)
      ? `/repos/${owner}/${repo}${page !== null && /^\d{1,4}$/.test(page) ? ` page=${page}` : ""}`
      : "unknown";
  } catch { return "unknown"; }
}
function retryDelay(_response, attempt, retryDelaysMs) {
  return retryDelaysMs[attempt];
}

const HTTP_ETAG = /^(?:W\/)?"(?:[\x21\x23-\x7e\x80-\xff])*"$/;
const isStrongEtag = etag => typeof etag === "string" && etag.startsWith('"');

const REQUEST_OPERATIONS = new Set([
  "release inventory", "release revalidation", "latest release", "commit inventory",
  "commit comparison", "branch continuity",
]);

function parseHeaderInt(headers, name) {
  const raw = headers?.get?.(name);
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : null;
}

function recordTelemetry(telemetry, response, { is304 = false } = {}) {
  if (!telemetry) return;
  if (is304) telemetry.notModified304 += 1;
  const remaining = parseHeaderInt(response?.headers, "x-ratelimit-remaining");
  const limit = parseHeaderInt(response?.headers, "x-ratelimit-limit");
  const used = parseHeaderInt(response?.headers, "x-ratelimit-used");
  if (remaining !== null) telemetry.rateLimitRemaining = remaining;
  if (limit !== null) telemetry.rateLimitLimit = limit;
  if (used !== null) telemetry.rateLimitUsed = used;
}

async function request(url, { fetchImpl, sleep, budget, telemetry = null, operation, headers = {}, allow304 = false, readResponse = null }) {
  if (!REQUEST_OPERATIONS.has(operation)) throw new Error("Event request operation is invalid");
  const retryDelaysMs = EVENT_LIMITS.retryDelaysMs;
  budget.admitLogical();
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    budget.admitAttempt();
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        redirect: "error",
        headers,
        signal: AbortSignal.timeout(EVENT_LIMITS.requestTimeoutMs),
      });
    } catch (error) {
      if (!retryableError(error) || attempt === retryDelaysMs.length) {
        throw eventError(`Event ${operation} request failed (target ${requestTarget(url)}, network ${networkErrorClass(error).label}, attempt ${attempt + 1} of ${retryDelaysMs.length + 1})`);
      }
      const delay = retryDelaysMs[attempt];
      budget.admitSleep(delay);
      await sleep(delay);
      continue;
    }
    if (response.status === 304 && allow304) {
      recordTelemetry(telemetry, response, { is304: true });
      return readResponse ? readResponse(response) : response;
    }
    recordTelemetry(telemetry, response);
    // A 429 window that outlasts the schedule cannot be retried out, and a header-less 403 limit
    // must stop the run rather than quarantine one repository.
    if (response.status === 429 && (response.headers.get("x-ratelimit-remaining") === "0"
      || Number(response.headers.get("retry-after")) * 1000 > retryDelaysMs.reduce((total, delay) => total + delay))) assertSystemicResponse(response);
    if (response.status === 403 && /rate limit/i.test((await response.clone?.().json().catch(() => null))?.message ?? "")) {
      throw new SystemicError("GitHub rate limit reached (status 403)");
    }
    if (!retryableStatus(response.status) || attempt === retryDelaysMs.length) assertSystemicResponse(response);
    if (!retryableStatus(response.status) || attempt === retryDelaysMs.length) {
      if (!readResponse) return response;
      try {
        return await readResponse(response);
      } catch (error) {
        if (!error?.[RETRYABLE_RESPONSE_BODY] || attempt === retryDelaysMs.length) throw error;
        const delay = retryDelaysMs[attempt];
        budget.admitSleep(delay);
        await sleep(delay);
        continue;
      }
    }
    const delay = retryDelay(response, attempt, retryDelaysMs);
    budget.admitSleep(delay);
    await sleep(delay);
  }
  throw new Error(`Event ${operation} request exhausted`);
}

async function json(response, label) {
  if (!response?.ok) throw new Error(`${label} returned ${response?.status}`);
  try {
    return await response.json();
  } catch {
    const error = new Error(`Invalid JSON for ${label}`);
    Object.defineProperty(error, RETRYABLE_RESPONSE_BODY, { value: true });
    throw error;
  }
}

function githubHtmlUrl(value, errorMessage, expectedPath) {
  let url;
  try { url = new URL(value); } catch { throw new Error(errorMessage); }
  const actualParts = url.pathname.split("/");
  const expectedPaths = Array.isArray(expectedPath) ? expectedPath : [expectedPath];
  const exactRepositoryPath = expectedPaths.some(pathname => {
    const expectedParts = pathname.split("/");
    return actualParts.length === expectedParts.length
      && actualParts.every((part, index) => (index === 1 || index === 2)
        ? part.toLowerCase() === expectedParts[index].toLowerCase()
        : part === expectedParts[index]);
  });
  if (typeof value !== "string" || !value.startsWith("https://github.com/")
      || url.protocol !== "https:" || url.hostname !== "github.com" || url.host !== "github.com"
      || url.username || url.password || url.port || url.search || url.hash
      || !exactRepositoryPath) throw new Error(errorMessage);
}

function releaseRecord(slug, value) {
  const canonicalSlug = normalizeSlug(slug).toLowerCase();
  const allowed = ["release_id", "tag_name", "name", "target_commitish", "draft", "prerelease", "created_at", "published_at", "html_url"];
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.id) || value.id < 1
    || ["tag_name", "target_commitish", "html_url"].some(key => typeof value[key] !== "string")
    || (value.name !== null && typeof value.name !== "string") || typeof value.draft !== "boolean" || typeof value.prerelease !== "boolean"
    || !validTime(value.created_at) || !validTime(value.published_at, true)) throw new Error(`Invalid release for ${slug}`);
  if (!value.tag_name || /[\u0000-\u001f\u007f]/.test(value.tag_name)) throw new Error(`Invalid release for ${slug}`);
  githubHtmlUrl(value.html_url, `Invalid release for ${slug}`, [
    `/${canonicalSlug}/releases/tag/${encodeURIComponent(value.tag_name)}`,
    `/${canonicalSlug}/releases/tag/${value.tag_name.split("/").map(encodeURIComponent).join("/")}`,
  ]);
  const record = {
    release_id: value.id,
    tag_name: value.tag_name,
    name: value.name,
    target_commitish: value.target_commitish,
    draft: value.draft,
    prerelease: value.prerelease,
    created_at: new Date(value.created_at).toISOString(),
    published_at: value.published_at === null ? null : new Date(value.published_at).toISOString(),
    html_url: value.html_url,
  };
  return { slug: canonicalSlug, ...Object.fromEntries(allowed.map(key => [key, record[key]])), metadata_sha256: canonicalHash({ slug: canonicalSlug, ...record }) };
}

function releaseNext(link, slug, page, itemCount) {
  if (link === null) return null;
  if (typeof link !== "string" || !link.trim()) throw new Error(`Invalid release Link for ${slug}`);
  const links = link.split(",").map(part => /^\s*<([^>]+)>\s*;\s*rel="([a-z]+)"\s*$/.exec(part));
  if (links.some(value => value === null)) throw new Error(`Invalid release Link for ${slug}`);
  const matches = links.filter(([, , rel]) => rel === "next");
  if (matches.length > 1) throw new Error(`Invalid release Link for ${slug}`);
  if (!matches.length) return null;
  let value;
  try { value = new URL(matches[0][1]); } catch { throw new Error(`Invalid release Link for ${slug}`); }
  const expected = repoPath(slug) + "/releases";
  const numericRepository = /^\/repositories\/[1-9]\d{0,19}\/releases$/.test(value.pathname);
  if (!matches[0][1].startsWith("https://api.github.com/")
    || value.protocol !== "https:" || value.hostname !== "api.github.com" || value.host !== "api.github.com"
    || value.pathname !== expected && !numericRepository || numericRepository && itemCount < 1
    || value.port !== "" || value.hash
    || value.username || value.password
    || value.searchParams.getAll("per_page").join() !== "100" || value.searchParams.getAll("page").length !== 1
    || Number(value.searchParams.get("page")) !== page + 1 || [...value.searchParams.keys()].some(key => key !== "per_page" && key !== "page")) {
    throw new Error(`Invalid release Link for ${slug}`);
  }
  return value.href;
}

async function collectReleaseInventory(slug, context) {
  const pages = [];
  let url = `https://api.github.com${repoPath(slug)}/releases?per_page=100&page=1`;
  const seenIds = new Set();
  for (let page = 1; page <= EVENT_LIMITS.maxReleasePages; page += 1) {
    const { response, value } = await request(url, {
      ...context,
      operation: "release inventory",
      headers: context.githubHeaders,
      readResponse: async response => ({ response, value: await json(response, `release inventory for ${slug}`) }),
    });
    if (!Array.isArray(value)) throw new Error(`Invalid release inventory for ${slug}`);
    const next = releaseNext(response.headers.get("link"), slug, page, value.length);
    // An over-cap list names its last page up front; fail on that instead of spending 40 requests.
    const last = /[?&]page=(\d+)>;\s*rel="last"/.exec(response.headers.get("link") ?? "");
    if (Number(last?.[1]) > EVENT_LIMITS.maxReleasePages) throw new Error(`Release page cap exceeded for ${slug}`);
    if (page === EVENT_LIMITS.maxReleasePages && next !== null) throw new Error(`Release page cap exceeded for ${slug}`);
    const records = value.map(entry => releaseRecord(slug, entry));
    if (page > 1 && records.length === 0) throw new Error(`Invalid release pagination for ${slug}`);
    for (const record of records) {
      if (seenIds.has(record.release_id)) throw new Error(`Duplicate release id for ${slug}`);
      seenIds.add(record.release_id);
    }
    const etag = response.headers.get("etag");
    if (etag !== null && !HTTP_ETAG.test(etag)) throw new Error(`Invalid release ETag for ${slug}`);
    pages.push({ url, etag, canonicalBody: stableJson(records), next, records });
    if (next === null) break;
    url = next;
  }
  // A single-page inventory is retrieved in one response with no pagination boundary,
  // so cross-page shift is impossible and revalidation is unnecessary.
  if (pages.length <= 1) {
    if (context.telemetry) context.telemetry.skippedSinglePageRevalidations += 1;
    return pages;
  }
  // Strong and weak ETags are both sent via If-None-Match so unchanged pages return
  // 304 without consuming GitHub REST rate-limit quota. A strong ETag must yield 304;
  // a weak or absent ETag returning 200 falls back to exact canonical body and Link equality.
  for (const [index, first] of pages.entries()) {
    // A full last page can gain a next Link without its body changing: compare the Link instead of trusting 304.
    const etag = first.next === null && first.records.length === 100 ? null : first.etag;
    const headers = { ...context.githubHeaders, ...(etag ? { "If-None-Match": etag } : {}) };
    const { response, value } = await request(first.url, {
      ...context,
      operation: "release revalidation",
      headers,
      allow304: Boolean(etag),
      readResponse: async response => ({
        response,
        value: response.status === 304 ? null : await json(response, `release revalidation for ${slug}`),
      }),
    });
    if (response.status === 304) continue;
    if (isStrongEtag(etag)) throw new Error(`Release ETag revalidation changed for ${slug} page ${index + 1}`);
    if (!Array.isArray(value)) throw new Error(`Release revalidation changed for ${slug} page ${index + 1}`);
    const next = releaseNext(response.headers.get("link"), slug, index + 1, value.length);
    const records = value.map(entry => releaseRecord(slug, entry));
    if (stableJson(records) !== first.canonicalBody || next !== first.next) throw new Error(`Release revalidation changed for ${slug} page ${index + 1}`);
  }
  return pages;
}

async function latestRelease(slug, inventory, context) {
  const url = `https://api.github.com${repoPath(slug)}/releases/latest`;
  const response = await request(url, { ...context, operation: "latest release", headers: context.githubHeaders });
  if (response.status === 404) return null;
  const record = releaseRecord(slug, await json(response, `latest release for ${slug}`));
  const existing = inventory.flatMap(page => page.records).find(value => value.release_id === record.release_id);
  if (!existing || existing.metadata_sha256 !== record.metadata_sha256) throw new Error(`Latest release is absent from complete inventory for ${slug}`);
  return record.release_id;
}

function priorFor(previous, slug) {
  if (!previous) return null;
  const raw = previous instanceof Map ? previous.get(slug.toLowerCase()) ?? previous.get(slug) : previous[slug] ?? previous[slug.toLowerCase()];
  if (!raw) return null;
  if (typeof raw.branch !== "string" || !SHA.test(raw.headSha ?? "")) throw new Error(`Invalid previous head for ${slug}`);
  return raw;
}

function commitRecord(slug, branch, value, ordinal) {
  const parents = value?.parents;
  const sha = value?.sha;
  if (!SHA.test(sha ?? "") || !Array.isArray(parents) || parents.some(parent => !SHA.test(parent?.sha ?? ""))
    || !validTime(value?.commit?.author?.date) || !validTime(value?.commit?.committer?.date)
    || (value.author !== null && (typeof value.author !== "object" || (value.author.login !== undefined && typeof value.author.login !== "string")))
    || typeof value.html_url !== "string") throw new Error(`Invalid commit for ${slug}`);
  githubHtmlUrl(value.html_url, `Invalid commit for ${slug}`, `/${normalizeSlug(slug).toLowerCase()}/commit/${sha}`);
  // Like release records: canonical lowercase slug and millisecond UTC timestamps,
  // which is the exact shape the observation ledger stores.
  return {
    slug: normalizeSlug(slug).toLowerCase(), sha, firstObservedOrdinal: ordinal, branch,
    authoredAt: new Date(value.commit.author.date).toISOString(), committedAt: new Date(value.commit.committer.date).toISOString(),
    authorLogin: value.author?.login ?? null, parentShas: parents.map(parent => parent.sha), htmlUrl: value.html_url,
  };
}

// A gap the page scan cannot bridge. The ledger has no "truncated" transition, so an over-cap
// advance is re-baselined as history_rewritten: the new head is recorded, no commit events are
// claimed for the window, and the next run fast-forwards from here.
async function diagnoseContinuity(slug, branch, priorHead, currentHead, context) {
  const base = `https://api.github.com${repoPath(slug)}`;
  const compare = await request(`${base}/compare/${priorHead}...${currentHead}`, { ...context, operation: "commit comparison", headers: context.githubHeaders });
  // GitHub answers 404 "No common ancestor" when the branch was replaced by an unrelated history
  // (magnitudedev/magnitude, 2026-09-22), and also when the old head was collected after a force
  // push. Either way the prior head cannot be an ancestor: a rewrite, once the branch ref below
  // proves the repository still resolves to the frozen head.
  const unrelated = compare?.status === 404;
  const result = unrelated ? { status: "diverged" } : await json(compare, `commit continuity for ${slug}`);
  if (!result || typeof result !== "object" || !["ahead", "behind", "diverged", "identical"].includes(result.status)) throw new Error(`Ambiguous commit continuity for ${slug}`);
  const cap = EVENT_LIMITS.maxCommitPages * 100;
  // Decided before the branch check: the comparison named both SHAs, and a repository busy enough
  // to exceed the cap usually pushes again while we look.
  // >= : the prior head of a gap of exactly `cap` commits sits one past the last scanned page.
  if (Number.isSafeInteger(result.ahead_by) && result.ahead_by >= cap) {
    return { transition: "history_rewritten", rebaseline: `commit gap of ${result.ahead_by} commits reaches the ${cap}-commit scan cap; commit events for this window are omitted` };
  }
  const ref = await request(`${base}/git/ref/heads/${encodeURIComponent(branch)}`, { ...context, operation: "branch continuity", headers: context.githubHeaders });
  const head = await json(ref, `branch continuity for ${slug}`);
  if (!head?.object || !SHA.test(head.object.sha ?? "") || head.object.sha !== currentHead) throw new Error(`Ambiguous commit continuity for ${slug}`);
  if (result.status === "behind" || result.status === "diverged") return { transition: "history_rewritten" };
  const aheadDetail = Number.isSafeInteger(result.ahead_by) ? ` (${result.ahead_by} commits ahead, cap ${cap})` : "";
  throw new Error(`Commit continuity gap for ${slug}${aheadDetail}`);
}

// GitHub lists commits newest first by committer date, which is not a topological order:
// a parent whose committer date is later than its child's -- a rebase, an amended date, a
// skewed clock on the machine that wrote it -- is listed above that child. The observation
// ledger requires every parent to be recorded after the commit that reaches it and rejects
// the whole refresh otherwise, so order the collected set by the graph, not by the dates.
// Seeding in listing order keeps a linear history exactly as GitHub returned it, which is
// every ordinary refresh: this reorders only the listings that would be rejected.
function reverseTopologicalOrder(records, headSha, slug) {
  const bySha = new Map(records.map(record => [record.sha, record]));
  const unplacedChildren = new Map([...bySha.keys()].map(value => [value, 0]));
  for (const record of records) {
    for (const parent of record.parentShas) {
      if (bySha.has(parent)) unplacedChildren.set(parent, unplacedChildren.get(parent) + 1);
    }
  }
  const ready = records.filter(record => unplacedChildren.get(record.sha) === 0);
  const ordered = [];
  for (let index = 0; index < ready.length; index += 1) {
    const record = ready[index];
    ordered.push(record);
    for (const parent of record.parentShas) {
      if (!bySha.has(parent)) continue;
      const remaining = unplacedChildren.get(parent) - 1;
      unplacedChildren.set(parent, remaining);
      if (remaining === 0) ready.push(bySha.get(parent));
    }
  }
  // A commit graph cannot contain a cycle, and the collection walks back from the frozen
  // head, so either of these means the listing is not the history it claims to be.
  if (ordered.length !== records.length) throw new Error(`Cyclic commit graph for ${slug}`);
  if (ordered.length && ordered[0].sha !== headSha) throw new Error(`Commit order does not start at the frozen head for ${slug}`);
  ordered.forEach((record, index) => { record.firstObservedOrdinal = index + 1; });
  return ordered;
}

async function collectCommits(repo, previous, context) {
  const slug = normalizeSlug(repo.slug);
  const branch = repo.default_branch;
  const headSha = repo.default_branch_head_sha;
  if (typeof branch !== "string" || !branch || !SHA.test(headSha ?? "")) throw new Error(`Invalid current head for ${slug}`);
  const prior = priorFor(previous, slug);
  if (!prior) return { head: { slug, branch, headSha, transition: "baseline" }, commits: [] };
  if (prior.branch !== branch) return { head: { slug, branch, headSha, transition: "branch_changed" }, commits: [] };
  if (prior.headSha === headSha) return { head: { slug, branch, headSha, transition: "unchanged" }, commits: [] };
  const records = [];
  const seen = new Set();
  let found = false;
  let gap = null;
  for (let page = 1; page <= EVENT_LIMITS.maxCommitPages && !found; page += 1) {
    const url = `https://api.github.com${repoPath(slug)}/commits?sha=${encodeURIComponent(branch)}&per_page=100&page=${page}`;
    const values = await json(await request(url, { ...context, operation: "commit inventory", headers: context.githubHeaders }), `commit inventory for ${slug}`);
    if (!Array.isArray(values)) throw new Error(`Invalid commit inventory for ${slug}`);
    if (page === 1 && !values.length) throw new Error(`Contradictory empty commit page for ${slug}`);
    let listed = values;
    if (page === 1) {
      // The facts were frozen at headSha a minute or two before this listing. A repository that
      // pushed in between lists its newer commits first; they belong to the next refresh, which
      // starts from headSha as its prior head, so facts and events still describe one instant.
      // A frozen head that is not on the first page at all (more than a page pushed, or history
      // rewritten under the run) is still a defect that stops the run.
      const frozenIndex = values.findIndex(value => value?.sha === headSha);
      if (frozenIndex === -1) throw new Error(`Current HEAD changed during commit collection for ${slug}`);
      if (frozenIndex > 0) process.stderr.write(`::notice::${slug}: ${frozenIndex} commit(s) pushed after the frozen head are left for the next refresh\n`);
      // Remembered as seen: page offsets run over the live listing, so a further push between
      // page fetches re-lists these newer commits lower down, and they must not be recorded here.
      for (const value of values.slice(0, frozenIndex)) if (typeof value?.sha === "string") seen.add(value.sha);
      listed = values.slice(frozenIndex);
    }
    for (const value of listed) {
      const record = commitRecord(slug, branch, value, records.length + 1);
      // GitHub commit pages can overlap while a branch advances.  The current
      // candidate is deduplicated by SHA; absence of the prior head is still
      // diagnosed below, so overlap cannot make a gap look successful.
      if (seen.has(record.sha)) continue;
      seen.add(record.sha);
      if (record.sha === prior.headSha) { found = true; break; }
      records.push(record);
    }
    if (!values.length) break;
    // Preflight: the prior head is further back than a full page, so ask for the size of the
    // gap once instead of scanning up to the cap for a repository that cannot be bridged.
    if (!found && page === 1 && values.length === 100) {
      gap = await diagnoseContinuity(slug, branch, prior.headSha, headSha, context).catch(error => {
        if (error instanceof SystemicError) throw error;
        return null; // within the cap, or the comparison failed: the page scan is the authority
      });
      if (gap) break;
    }
  }
  if (!found) {
    const { transition, rebaseline } = gap ?? await diagnoseContinuity(slug, branch, prior.headSha, headSha, context);
    return { head: { slug, branch, headSha, transition }, commits: [], rebaseline };
  }
  return { head: { slug, branch, headSha, transition: "fast_forward" }, commits: reverseTopologicalOrder(records, headSha, slug) };
}

const EVENT_CONCURRENCY = 6;

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

export function createEventTelemetry() {
  return {
    notModified304: 0,
    skippedSinglePageRevalidations: 0,
    rateLimitRemaining: null,
    rateLimitLimit: null,
    rateLimitUsed: null,
  };
}

export async function collectRepositoryEvents(repositories, {
  previous = {},
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  collectionContext = null,
  telemetry = null,
  now = Date.now,
  originEpochMs,
  token = "",
} = {}) {
  if (!Array.isArray(repositories) || repositories.length < 1 || repositories.length > EVENT_LIMITS.maxRepositories) throw new Error(`Repository events require 1-${EVENT_LIMITS.maxRepositories} repositories`);
  if (typeof fetchImpl !== "function" || typeof sleep !== "function") throw new Error("fetchImpl and sleep must be functions");
  if (collectionContext !== null && (!isEventCollectionContext(collectionContext) || originEpochMs !== undefined || now !== Date.now)) {
    throw new Error("Event collection context rejects numeric or clock overrides");
  }
  const budget = collectionContext?.budget ?? createEventBudget({ now, originEpochMs });
  if (typeof token !== "string" || /[\r\n]/.test(token)) throw new Error("GitHub event token is invalid");
  const githubHeaders = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const shared = { fetchImpl, sleep, budget, telemetry: telemetry ?? createEventTelemetry(), githubHeaders };
  const seen = new Set();
  const normalized = repositories.map(repository => {
    const slug = normalizeSlug(repository?.slug);
    if (seen.has(slug.toLowerCase())) throw new Error(`Duplicate repository event input: ${slug}`);
    seen.add(slug.toLowerCase());
    return { repository, slug };
  });
  const outcomes = await mapWithConcurrency(normalized, EVENT_CONCURRENCY, async ({ repository, slug }) => {
    const started = Date.now();
    const context = { ...shared, budget: { ...budget, admitAttempt() {
      if (Date.now() - started > QUARANTINE_LIMITS.repositoryWindowMs) throw new Error(`Repository time budget of ${QUARANTINE_LIMITS.repositoryWindowMs}ms exceeded for ${slug}`);
      budget.admitAttempt();
    } } };
    try {
    const pages = await collectReleaseInventory(slug, context);
    const inventory = pages.flatMap(page => page.records);
    const latestReleaseId = await latestRelease(slug, pages, context);
    const commitEvents = await collectCommits(repository, previous, context);
    return {
      slug,
      inventory,
      latestReleaseId,
      head: commitEvents.head,
      commits: commitEvents.commits,
      rebaseline: commitEvents.rebaseline,
      estimate: { slug, rows: [], sourcePayloadSha256: OSS_ESTIMATE_DISCONTINUATION_SHA256, publicRows: [] },
    };
    } catch (error) {
      if (error instanceof SystemicError) throw error;
      return { slug, failure: error.message };
    }
  });
  const perRepo = outcomes.filter(entry => entry.failure === undefined);
  const quarantined = outcomes.filter(entry => entry.failure !== undefined).map(entry => ({ slug: entry.slug, action: "quarantined", reason: entry.failure }));
  assertQuarantineWithinLimits(quarantined, outcomes.length);
  const rebaselined = perRepo.filter(entry => entry.rebaseline).map(entry => ({ slug: entry.slug, action: "rebaselined", reason: entry.rebaseline }));
  const releases = [];
  const latestReleaseIds = {};
  const commits = [];
  const heads = [];
  const estimates = [];
  for (const entry of perRepo) {
    releases.push(...entry.inventory);
    latestReleaseIds[entry.slug.toLowerCase()] = entry.latestReleaseId;
    heads.push(entry.head);
    commits.push(...entry.commits);
    estimates.push(entry.estimate);
  }
  return Object.freeze({ releases: Object.freeze(releases), latestReleaseIds, commits: Object.freeze(commits), heads: Object.freeze(heads), estimates: Object.freeze(estimates), budgetReceipt: budget.receipt(), quarantined, rebaselined });
}

export function validatePriorHeadsPayload(facts, payload, { parentEvidence, parentDatabasePath = null } = {}) {
  const keys = ["version", "snapshotId", "scope", "parentDatabaseSha256", "snapshotSeq", "headCount", "headsSha256", "heads"];
  if (!facts || !Array.isArray(facts.repositories) || !/^[a-f0-9]{40}$/.test(facts.hydrationSourceSha ?? "")
      || !payload || !exactKeys(payload, keys)
      || payload.version !== 1 || payload.snapshotId !== facts.parentSnapshotId || payload.scope !== "all_historical"
      || !payload.heads || Array.isArray(payload.heads) || typeof payload.heads !== "object") {
    throw new Error("Prior head payload is invalid");
  }
  const active = facts.repositories.map(repository => normalizeSlug(repository?.slug).toLowerCase());
  if (new Set(active).size !== active.length) throw new Error("Prior head payload has duplicate active repositories");
  const headKeys = Object.keys(payload.heads);
  if (payload.headCount !== headKeys.length || !Number.isSafeInteger(payload.headCount) || payload.headCount < 0
      || payload.headsSha256 !== canonicalHash(payload.heads)
      || headKeys.join("\0") !== [...headKeys].sort().join("\0")) {
    throw new Error("Prior head payload receipt is invalid");
  }
  if (!parentEvidence || !exactKeys(parentEvidence, ["version", "parent_database", "production_source_sha", "historical_heads", "legacy_baseline_receipt"])
      || ![1, 2].includes(parentEvidence.version) || !parentEvidence.legacy_baseline_receipt
      || Array.isArray(parentEvidence.legacy_baseline_receipt) || typeof parentEvidence.legacy_baseline_receipt !== "object"
      || parentEvidence.production_source_sha !== facts.hydrationSourceSha) {
    throw new Error("Prior head parent evidence is invalid");
  }
  const historicalEvidence = parentEvidence.historical_heads;
  if (!exactKeys(historicalEvidence, ["scope", "head_count", "heads_sha256"])
      || historicalEvidence.scope !== "all_historical"
      || historicalEvidence.head_count !== payload.headCount
      || historicalEvidence.heads_sha256 !== payload.headsSha256) {
    throw new Error("Prior head historical evidence is mismatched");
  }
  if (facts.parentSnapshotId === null) {
    if (payload.parentDatabaseSha256 !== null || payload.snapshotSeq !== null || headKeys.length !== 0) {
      throw new Error("Migration prior head payload is invalid");
    }
    if (!exactKeys(parentEvidence.parent_database, ["missing"]) || parentEvidence.parent_database.missing !== true
        || (parentDatabasePath !== null && existsSync(parentDatabasePath))) {
      throw new Error("Migration prior head parent evidence is invalid");
    }
  } else if (!/^[a-f0-9]{64}$/.test(payload.parentDatabaseSha256 ?? "")
      || !Number.isSafeInteger(payload.snapshotSeq) || payload.snapshotSeq < 1) {
    throw new Error("Refresh prior head provenance is invalid");
  } else {
    const databaseEvidence = parentEvidence.parent_database;
    if (!databaseEvidence || Array.isArray(databaseEvidence) || typeof databaseEvidence !== "object"
        || databaseEvidence.file_sha256 !== payload.parentDatabaseSha256
        || databaseEvidence.last_snapshot_seq !== payload.snapshotSeq
        || databaseEvidence.last_snapshot_id !== payload.snapshotId) {
      throw new Error("Refresh prior head parent evidence is mismatched");
    }
    if (parentDatabasePath !== null) {
      let actualSha256;
      try { actualSha256 = createHash("sha256").update(readFileSync(parentDatabasePath)).digest("hex"); } catch {
        throw new Error("Refresh prior head parent database is unavailable");
      }
      if (actualSha256 !== payload.parentDatabaseSha256) throw new Error("Refresh prior head parent database is mismatched");
    }
  }
  const historical = {};
  for (const slug of headKeys) {
    if (normalizeSlug(slug).toLowerCase() !== slug) throw new Error("Prior head identity is invalid");
    const value = payload.heads[slug];
    if (!exactKeys(value, ["branch", "headSha"]) || typeof value.branch !== "string" || !value.branch
        || /[\u0000-\u001f\u007f]/.test(value.branch) || !SHA.test(value.headSha ?? "")) {
      throw new Error("Refresh prior head is invalid");
    }
    historical[slug] = { branch: value.branch, headSha: value.headSha };
  }
  return Object.fromEntries(active.filter(slug => Object.hasOwn(historical, slug)).map(slug => [slug, historical[slug]]));
}

export function bindFrozenEventEnvelope(facts, collected) {
  if (!facts || facts.version !== 1 || !Array.isArray(facts.repositories)
      || !/^[0-9]{14}-[a-f0-9]{16}$/.test(facts.snapshotId ?? "")
      || !/^[a-f0-9]{40}$/.test(facts.inputSourceSha ?? "")
      || !/^[a-f0-9]{40}$/.test(facts.hydrationSourceSha ?? "")
      || !/^[a-f0-9]{64}$/.test(facts.activeSetSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(facts.sourceSetSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(facts.runContextSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(facts.factsSha256 ?? "")) {
    throw new Error("Frozen facts binding is invalid");
  }
  const slugs = facts.repositories.map(repository => normalizeSlug(repository?.slug).toLowerCase());
  if (new Set(slugs).size !== slugs.length
      || facts.activeSetSha256 !== canonicalHash([...slugs].sort())
      || facts.factsSha256 !== canonicalHash({
        snapshot_id: facts.snapshotId,
        input_source_sha: facts.inputSourceSha,
        repositories: facts.repositories,
      })) {
    throw new Error("Frozen facts hash binding is invalid");
  }
  if (!collected || !Array.isArray(collected.heads) || !Array.isArray(collected.releases)
      || !Array.isArray(collected.commits) || !Array.isArray(collected.estimates)
      || !collected.latestReleaseIds || Array.isArray(collected.latestReleaseIds)
      || typeof collected.latestReleaseIds !== "object") {
    throw new Error("Collected event set is invalid");
  }
  if (Object.keys(collected.latestReleaseIds).length !== slugs.length
      || slugs.some(slug => !Object.hasOwn(collected.latestReleaseIds, slug))) {
    throw new Error("Collected latest-release set is incomplete");
  }
  const content = {
    heads: collected.heads,
    releases: collected.releases,
    latestReleaseIds: collected.latestReleaseIds,
    commits: collected.commits,
    estimates: collected.estimates,
    budgetReceipt: collected.budgetReceipt,
  };
  return {
    ...content,
    version: 1,
    snapshotId: facts.snapshotId,
    activeSetSha256: facts.activeSetSha256,
    factsSha256: facts.factsSha256,
    sourceSetSha256: facts.sourceSetSha256,
    runContextSha256: facts.runContextSha256,
    completeSetSha256: canonicalHash(content),
  };
}

const FROZEN_FACT_KEYS = [
  "version", "snapshotId", "observedAtUtc", "observedAtKst", "statsDate", "parentSnapshotId",
  "inputSourceSha", "hydrationSourceSha", "productionManifestStatus", "productionManifestSha256",
  "runContextSha256", "trendingSourceSha256", "sourceSetSha256",
  "activeSetSha256", "factsSha256", "repositories", "readmes", "budgetReceipt",
];

function validBudgetReceipt(value) {
  return exactKeys(value, ["logicalRequests", "httpAttempts", "originEpochMs", "eventDeadlineEpochMs"])
    && Object.values(value).every(number => Number.isSafeInteger(number) && number >= 0)
    && value.eventDeadlineEpochMs === value.originEpochMs + EVENT_LIMITS.eventWindowMs
    && value.logicalRequests <= EVENT_LIMITS.maxLogicalRequests
    && value.httpAttempts <= EVENT_LIMITS.maxAttempts;
}

export function validateFrozenFactsPayload(value) {
  if (!exactKeys(value, FROZEN_FACT_KEYS) || value.version !== 1
      || !/^[0-9]{14}-[a-f0-9]{16}$/.test(value.snapshotId ?? "")
      || !/^[a-f0-9]{40}$/.test(value.inputSourceSha ?? "")
      || !/^[a-f0-9]{40}$/.test(value.hydrationSourceSha ?? "")
      || !["verified_v0", "verified_v1", "verified_404"].includes(value.productionManifestStatus)
      || (value.productionManifestStatus === "verified_404"
        ? value.productionManifestSha256 !== null
        : !/^[a-f0-9]{64}$/.test(value.productionManifestSha256 ?? ""))
      || ((value.productionManifestStatus === "verified_v1") === (value.parentSnapshotId === null))
      || !/^[a-f0-9]{64}$/.test(value.runContextSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(value.sourceSetSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(value.activeSetSha256 ?? "")
      || !/^[a-f0-9]{64}$/.test(value.factsSha256 ?? "")
      || !Array.isArray(value.repositories) || value.repositories.length < 10 || value.repositories.length > EVENT_LIMITS.maxRepositories
      || !value.readmes || Array.isArray(value.readmes) || typeof value.readmes !== "object"
      || !validBudgetReceipt(value.budgetReceipt)
      || !exactKeys(value.trendingSourceSha256, ["daily", "weekly", "monthly"])
      || Object.values(value.trendingSourceSha256).some(hash => !/^[a-f0-9]{64}$/.test(hash))) {
    throw new Error("Frozen facts envelope is invalid");
  }
  const runContext = {
    observedAtUtc: value.observedAtUtc,
    observedAtKst: value.observedAtKst,
    statsDateKst: value.statsDate,
    snapshotId: value.snapshotId,
    parentSnapshotId: value.parentSnapshotId,
    parentSourceSha: value.parentSnapshotId === null ? null : value.hydrationSourceSha,
  };
  if (value.runContextSha256 !== canonicalHash(runContext)) throw new Error("Frozen run context hash is invalid");
  if (value.sourceSetSha256 !== canonicalHash({
    input_source_sha: value.inputSourceSha,
    hydration_source_sha: value.hydrationSourceSha,
    production_manifest_status: value.productionManifestStatus,
    production_manifest_sha256: value.productionManifestSha256,
    run_context_sha256: value.runContextSha256,
    trending_source_sha256: value.trendingSourceSha256,
  })) throw new Error("Frozen source-set hash is invalid");
  const slugs = value.repositories.map(repository => normalizeSlug(repository?.slug).toLowerCase());
  if (new Set(slugs).size !== slugs.length || value.activeSetSha256 !== canonicalHash([...slugs].sort())
      || value.factsSha256 !== canonicalHash({
        snapshot_id: value.snapshotId,
        input_source_sha: value.inputSourceSha,
        repositories: value.repositories,
      })) throw new Error("Frozen facts hash binding is invalid");
  if (Object.keys(value.readmes).length !== slugs.length || slugs.some(slug => !Object.hasOwn(value.readmes, slug))) {
    throw new Error("Frozen README set is incomplete");
  }
  for (const [index, slug] of slugs.entries()) {
    const repository = value.repositories[index];
    const readme = value.readmes[slug];
    if (!exactKeys(readme, ["path", "blobSha", "contentSha256", "markdown"])) throw new Error("Frozen README envelope is invalid");
    if (repository.readme_status === "absent") {
      if ([readme.path, readme.blobSha, readme.contentSha256, readme.markdown, repository.readme_locale].some(item => item !== null)
          || !isReadmeVariantSet(repository.readme_variants, null) || repository.readme_variants.length !== 0) throw new Error("Frozen README absence is invalid");
    } else if (repository.readme_status !== "present" || readme.path !== repository.readme_path
        || readme.blobSha !== repository.readme_blob_sha || readme.contentSha256 !== repository.readme_content_sha256
        || repository.readme_locale !== inferReadmeLocale(repository.readme_path)
        || !isReadmeVariantSet(repository.readme_variants, repository.readme_path)
        || typeof readme.markdown !== "string"
        || createHash("sha256").update(Buffer.from(readme.markdown, "utf8")).digest("hex") !== readme.contentSha256) {
      throw new Error("Frozen README identity is invalid");
    }
  }
  return value;
}

export function parseFrozenFactsBytes(bytes) {
  return validateFrozenFactsPayload(parseJsonStrict(bytes, "frozen facts", MAX_FROZEN_FACTS_BYTES));
}

function assertOutsideCheckout(target, label) {
  if (typeof target !== "string" || !target) throw new Error(`${label} path is required`);
  const resolved = path.resolve(target);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const relative = path.relative(root, resolved);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error(`${label} must be outside the tracked checkout`);
  }
  return resolved;
}

function writeNewEventJson(target, value) {
  const resolved = assertOutsideCheckout(target, "Event output");
  if (existsSync(resolved)) throw new Error("Event output already exists");
  mkdirSync(path.dirname(resolved), { recursive: true });
  const pending = `${resolved}.${process.pid}.tmp`;
  try {
    writeFileSync(pending, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(pending, resolved);
  } finally {
    rmSync(pending, { force: true });
  }
}

export function verifyFrozenParentInputs({
  parentDatabasePath,
  parentEvidencePath,
  priorHeadsPath,
  python = process.env.PYTHON ?? "python",
  verifierScriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "derive_repository_artifacts.py"),
} = {}) {
  const result = spawnSync(python, [
    verifierScriptPath,
    "verify-parent-inputs",
    "--parent-database", parentDatabasePath,
    "--parent-evidence", parentEvidencePath,
    "--prior-heads", priorHeadsPath,
  ], {
    cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    encoding: "utf8",
    windowsHide: true,
    // Remeasure the complete immutable SQLite parent even with a compact v2
    // receipt; keep a bounded five-minute ceiling for the self-hosted runner.
    timeout: 300_000,
    maxBuffer: 64 * 1024,
  });
  if (result.error || result.status !== 0 || !/^\{"verified":true,"version":1\}\r?\n$/.test(result.stdout ?? "")) {
    throw new Error("Frozen parent input verification failed");
  }
  return true;
}

function parentDatabaseSha256(target) {
  if (!existsSync(target)) return null;
  try { return createHash("sha256").update(readFileSync(target)).digest("hex"); } catch {
    throw new Error("Frozen parent database is unavailable");
  }
}

function frozenFileUnchanged(target, expected) {
  try { return expected.equals(readFileSync(target)); } catch { return false; }
}

function withoutRepositories(facts, entries) {
  const repositories = dropRepositories(facts.repositories, entries.map(entry => entry.slug), entries[0].reason);
  const active = repositories.map(repository => repository.slug.toLowerCase());
  return validateFrozenFactsPayload({
    ...facts,
    repositories,
    readmes: Object.fromEntries(active.map(slug => [slug, facts.readmes[slug]])),
    activeSetSha256: canonicalHash([...active].sort()),
    factsSha256: canonicalHash({ snapshot_id: facts.snapshotId, input_source_sha: facts.inputSourceSha, repositories }),
  });
}

function replaceJson(target, value) {
  const pending = `${target}.${process.pid}.tmp`;
  writeFileSync(pending, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx" });
  renameSync(pending, target);
}

function reportBudgetSummary(receipt, telemetry, status, stepSummaryPath = process.env.GITHUB_STEP_SUMMARY) {
  const billableAttempts = Math.max(0, receipt.httpAttempts - telemetry.notModified304);
  const summary = {
    status,
    logicalRequests: receipt.logicalRequests,
    httpAttempts: receipt.httpAttempts,
    notModified304: telemetry.notModified304,
    billableAttempts,
    skippedSinglePageRevalidations: telemetry.skippedSinglePageRevalidations,
    rateLimitRemaining: telemetry.rateLimitRemaining,
    rateLimitLimit: telemetry.rateLimitLimit,
    rateLimitUsed: telemetry.rateLimitUsed,
  };
  process.stderr.write(`event_budget_summary=${JSON.stringify(summary)}\n`);
  if (typeof stepSummaryPath === "string" && stepSummaryPath.trim()) {
    try {
      const rateLimitText = summary.rateLimitRemaining !== null
        ? `${summary.rateLimitRemaining}/${summary.rateLimitLimit ?? "?"} remaining (used ${summary.rateLimitUsed ?? "?"})`
        : "not observed";
      appendFileSync(
        stepSummaryPath,
        `### GitHub Event Collection Budget (${status})\n`
        + `- Logical requests (cumulative incl. facts): ${summary.logicalRequests}\n`
        + `- HTTP attempts: ${summary.httpAttempts} (304 Not Modified: ${summary.notModified304}, billable upper bound: ${summary.billableAttempts})\n`
        + `- Single-page revalidations skipped: ${summary.skippedSinglePageRevalidations}\n`
        + `- Rate limit header: ${rateLimitText}\n\n`,
        "utf8",
      );
    } catch {
      // Summary file emission is diagnostic only and must never mask the collection outcome.
    }
  }
  return summary;
}

export async function runFrozenEventCollection({
  factsPath,
  eventsOut,
  budgetStatePath,
  priorHeadsPath,
  parentEvidencePath,
  parentDatabasePath,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = Date.now,
  token = "",
  verifyParentInputs = verifyFrozenParentInputs,
} = {}) {
  const resolved = [
    assertOutsideCheckout(factsPath, "Frozen facts"),
    assertOutsideCheckout(eventsOut, "Event output"),
    assertOutsideCheckout(budgetStatePath, "Event budget state"),
    assertOutsideCheckout(priorHeadsPath, "Prior heads"),
    assertOutsideCheckout(parentEvidencePath, "Parent evidence"),
    assertOutsideCheckout(parentDatabasePath, "Parent database"),
  ];
  if (new Set(resolved).size !== resolved.length) throw new Error("Frozen event CLI paths must not alias");
  const facts = parseFrozenFactsBytes(readFileSync(resolved[0]));
  const priorBytes = readFileSync(resolved[3]);
  const parentEvidenceBytes = readFileSync(resolved[4]);
  const priorPayload = parseJsonStrict(priorBytes, "prior heads", 16 * 1024 * 1024);
  const parentEvidence = parseJsonStrict(parentEvidenceBytes, "parent evidence", 64 * 1024 * 1024);
  const previous = validatePriorHeadsPayload(facts, priorPayload, {
    parentEvidence,
    parentDatabasePath: resolved[5],
  });
  if (typeof verifyParentInputs !== "function") throw new Error("Frozen parent verifier is invalid");
  const parentDatabaseBefore = parentDatabaseSha256(resolved[5]);
  await verifyParentInputs({
    parentDatabasePath: resolved[5],
    parentEvidencePath: resolved[4],
    priorHeadsPath: resolved[3],
  });
  if (parentDatabaseSha256(resolved[5]) !== parentDatabaseBefore) {
    throw new Error("Frozen parent database changed during verification");
  }
  if (!frozenFileUnchanged(resolved[3], priorBytes) || !frozenFileUnchanged(resolved[4], parentEvidenceBytes)) {
    throw new Error("Frozen parent evidence changed during verification");
  }
  const collectionContext = createPersistentEventCollectionContext({ statePath: resolved[2], now, create: false });
  if (stableJson(collectionContext.budget.receipt()) !== stableJson(facts.budgetReceipt)) {
    throw new Error("Persisted event budget does not continue the frozen facts receipt");
  }
  const telemetry = createEventTelemetry();
  let collected;
  let collectionStatus = "failed";
  try {
    collected = await collectRepositoryEvents(facts.repositories, {
      previous,
      fetchImpl,
      sleep,
      collectionContext,
      telemetry,
      token,
    });
    collectionStatus = "ok";
  } finally {
    reportBudgetSummary(collectionContext.budget.receipt(), telemetry, collectionStatus);
  }
  if (parentDatabaseSha256(resolved[5]) !== parentDatabaseBefore) {
    throw new Error("Frozen parent database changed during event collection");
  }
  if (!frozenFileUnchanged(resolved[3], priorBytes) || !frozenFileUnchanged(resolved[4], parentEvidenceBytes)) {
    throw new Error("Frozen parent evidence changed during event collection");
  }
  const boundFacts = collected.quarantined.length ? withoutRepositories(facts, collected.quarantined) : facts;
  const envelope = bindFrozenEventEnvelope(boundFacts, collected);
  // Facts are rewritten before anything downstream reads them, so facts and events stay one set.
  if (boundFacts !== facts) replaceJson(resolved[0], boundFacts);
  writeNewEventJson(resolved[1], envelope);
  reportQuarantine("events", [...collected.quarantined, ...collected.rebaselined], `${resolved[1]}.quarantine.json`);
  return envelope;
}

function parseEventCliArgs(argv) {
  const allowed = new Set(["--facts", "--events-out", "--budget-state", "--prior-heads", "--parent-evidence", "--parent-database"]);
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(key) || !value || Object.hasOwn(values, key)) throw new Error("Invalid frozen event CLI arguments");
    values[key] = value;
  }
  if (Object.keys(values).length !== allowed.size) throw new Error("Invalid frozen event CLI arguments");
  return values;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = parseEventCliArgs(process.argv.slice(2));
  const numericOverrides = Object.keys(process.env).filter(name => /^EVENT_.*(?:CAP|LIMIT|TIMEOUT|DEADLINE|ATTEMPTS|RETRIES)$/i.test(name));
  if (numericOverrides.length) throw new Error("Event numeric overrides are forbidden");
  const result = await runFrozenEventCollection({
    factsPath: args["--facts"],
    eventsOut: args["--events-out"],
    budgetStatePath: args["--budget-state"],
    priorHeadsPath: args["--prior-heads"],
    parentEvidencePath: args["--parent-evidence"],
    parentDatabasePath: args["--parent-database"],
    token: process.env.GITHUB_TOKEN ?? "",
  });
  console.log(JSON.stringify({ version: result.version, snapshotId: result.snapshotId, completeSetSha256: result.completeSetSha256 }));
}
