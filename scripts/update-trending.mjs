import { createHash, randomUUID } from "node:crypto";
import {
  readFile,
  mkdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readRunContext, validateRunContext } from "./run-context.mjs";
import {
  collectRepositoryEvents,
  createPersistentEventCollectionContext,
  EVENT_LIMITS,
  hashCanonicalJson,
  isEventCollectionContext,
  parseFrozenFactsBytes,
} from "./collect-repository-events.mjs";
import { parseJsonStrict } from "./build-pages-artifact.mjs";
// The taxonomy and its version live with the judgments that produce them. Until this
// module classified with TypeSafe it kept its own regex table, whose ids doubled as
// the taxonomy; the regexes stopped deciding anything and the copy was left to drift.
import { FIELD_TAG_IDS, FORM_TAG_IDS, TAG_RULE_VERSION } from "./classification-judgments.mjs";
import { isEnrichmentModel, isSupportedSummaryProducer } from "./enrichment-models.mjs";
import { detectReadmeVariantPaths, inferReadmeLocale, isReadmeVariantSet } from "./readme-variants.mjs";
import { classifyRepository as classifyRepositoryWithJev, unavailableClassification } from "./typesafe-client.mjs";

const PERIODS = {
  daily: { field: "stars_daily", label: "today" },
  weekly: { field: "stars_weekly", label: "this week" },
  monthly: { field: "stars_monthly", label: "this month" },
};

// Trending candidates whose upstream data cannot be collected at all, so the
// refresh would fail closed on them every run. Filtered in mergeTrendingPeriods
// -- before the union size gate, before any facts request, and before the
// event collector -- so an excluded slug never reaches the frozen facts, the
// observation ledger, or the page. Nothing here changes a schema or a receipt:
// an excluded repository is simply never a candidate.
export const REPOSITORY_EXCLUSIONS = Object.freeze({
  "clshortfuse/renodx": Object.freeze({
    reason: "GitHub releases listing returns a deterministic 504: 520 releases, newest release carries 539 assets (~0.9 MB of JSON per release); the full inventory (~443 MiB) cannot be served or fetched inside the 15-minute event window under the per_page=100 contract",
    decidedOn: "2026-09-05",
    revisit: "when the rolling snapshot release is pruned or the release-inventory contract changes",
  }),
  "nousresearch/hermes-agent": Object.freeze({
    reason: "GitHub commit-list API returns a deterministic 500 for this repository: /commits?sha=main pages that include commit positions 31-32, 36-37 and 39-40 fail at every page size down to per_page=1 (2026-09-05 12:38Z and 17:17Z refreshes, reproduced by hand at 05:20 KST 2026-09-06), while GET /commits/{sha} for the same commits succeeds; the collector cannot rebuild the list order from single-commit reads without a graph walk, so the repository is excluded until GitHub serves the list again",
    decidedOn: "2026-09-06",
    revisit: "when GET /repos/NousResearch/hermes-agent/commits?sha=main&per_page=100&page=1 returns 200 again, or when the collector gains a single-commit fallback for 5xx list pages",
  }),
  "ever-co/ever-gauzy": Object.freeze({
    reason: "GitHub releases listing currently advertises 43 pages at per_page=100 (page 20 still has rel=next page 21), exceeding the collector's 20-page release-inventory contract; the full inventory cannot be collected within the bounded event run",
    decidedOn: "2026-09-13",
    revisit: "when the releases listing is pruned below 20 pages or the release-inventory contract changes",
  }),
  "builderio/agent-native": Object.freeze({
    reason: "GitHub releases listing advertises 26 pages at per_page=100 (about 2,600 releases since 2026-03-24, roughly four new pages a month), exceeding the collector's 20-page release-inventory contract; it stopped seven scheduled refreshes 2026-09-20 13:33Z to 2026-09-22 08:27Z with \"Release page cap exceeded\"",
    decidedOn: "2026-09-23",
    revisit: "when the releases listing is pruned below 20 pages or the release-inventory contract changes",
  }),
  "yetone/magpie": Object.freeze({
    reason: "GitHub releases listing advertises 3,573 releases at per_page=100 (36 pages, roughly 100 new releases a day, newest v0.1.4946 at 2026-11-27T10:06Z) against the collector's 40-page release-inventory cap, so it reaches the cap in about four days; the page-by-page inventory and revalidation take minutes while a release lands every ~15 minutes, so the exact revalidation failed with \"Release revalidation changed\" (2026-11-26 12:24Z page 6, 2026-11-27 10:32Z page 30) and with \"Release page cap exceeded\" (2026-11-24); it stopped the 2026-11-24, 2026-11-26 and 2026-11-27 scheduled refreshes and a manual dispatch",
    decidedOn: "2026-11-27",
    revisit: "when the release-inventory contract becomes incremental (stop at the previously observed release id) or the releases listing stops growing past the page cap",
  }),
  "boykopovar/anyps5": Object.freeze({
    reason: "Repository pushed over 24,000 commits ahead of the recorded observation head (24,833 ahead at 2026-11-10T23:40Z), exceeding the collector's 80-page (8,000 commits) continuity scan contract and causing repeated 'Commit continuity gap' / 'Ambiguous commit continuity' failures in Collect complete repository events",
    decidedOn: "2026-11-11",
    revisit: "when commit churn stabilizes or the collector supports fast-forward ancestry resolution without linear pagination",
  }),
  "stablyai/orca": Object.freeze({
    reason: "Repository pushed 17,344 commits ahead of the recorded observation head after its 2026-10-28 re-entry, exceeding the collector's 80-page (8,000 commits) continuity scan contract and causing 'Commit continuity gap' failures in Collect complete repository events",
    decidedOn: "2026-12-19",
    revisit: "when commit churn stabilizes or the collector supports fast-forward ancestry resolution without linear pagination",
  }),
  "earendil-works/pi": Object.freeze({
    reason: "Repository pushed 9,753 commits ahead of the recorded observation head (snapshot 33 on 2026-09-16, 9b791a4c...a6f957f2), exceeding the collector's 80-page (8,000 commits) continuity scan contract and causing 'Commit continuity gap' failures in Collect complete repository events",
    decidedOn: "2026-12-24",
    revisit: "when commit churn stabilizes or the collector supports fast-forward ancestry resolution without linear pagination",
  }),
});

export function repositoryExclusion(slug) {
  return REPOSITORY_EXCLUSIONS[String(slug).toLowerCase()] ?? null;
}
const ENRICHMENT_SCHEMA_VERSION = 3;
const SUMMARY_PROMPT_SCHEMA_VERSION = 3;
const SUMMARY_FIELDS = ["goal", "usage", "pros", "cons", "fit"];
const SUMMARY_LOCALES = ["en", "ko", "zh-CN", "es", "ja"];
const MAX_README_BYTES = 2 * 1024 * 1024;
const SUMMARY_SOURCE_KEYS = ["kind", "slug", "path", "blob_sha", "content_sha256", "provider", "interface", "cli_version", "auth_method", "api_provider", "model", "schema_version", "prompt_schema_version", "translation_applicable"];
const SUMMARY_PRODUCER_KEYS = ["provider", "interface", "cli_version", "auth_method", "api_provider", "model"];

function periodConfig(period) {
  const config = PERIODS[period];
  if (!config) throw new Error(`Unsupported Trending period: ${period}`);
  return config;
}

function normalizeSlug(path) {
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new Error(`Invalid repository path: ${path}`);
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(decoded)) {
    throw new Error(`Invalid repository path: ${path}`);
  }
  return decoded;
}

export function parseTrendingHtml(html, period) {
  const { field, label } = periodConfig(period);
  if (typeof html !== "string" || !html.trim()) throw new Error("Trending HTML is empty");

  const repos = [];
  const seen = new Set();
  const articles = html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/gi);
  for (const [, attributes, body] of articles) {
    if (!/\bclass\s*=\s*(?:"[^"]*\bBox-row\b[^"]*"|'[^']*\bBox-row\b[^']*')/i.test(attributes)) continue;

    const heading = body.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? "";
    const path = heading.match(/<a\b[^>]*\bhref\s*=\s*(?:"\/([^"?#]+)"|'\/([^'?#]+)')/i);
    if (!path) throw new Error("Invalid Trending repository link");
    const slug = normalizeSlug(path[1] ?? path[2]);

    const gainPattern = new RegExp(`^([\\d,]+)\\s+stars?\\s+${label.replaceAll(" ", "\\s+")}$`, "i");
    const gains = [...body.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)]
      .map(([, content]) => content.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().match(gainPattern))
      .filter(Boolean);
    const rawGain = gains.length === 1 ? gains[0][1] : "";
    const value = /^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(rawGain)
      ? Number(rawGain.replaceAll(",", ""))
      : NaN;
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${period} star gain for ${slug}`);

    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate repository in ${period} Trending: ${slug}`);
    seen.add(key);
    const languageColorTag = [...body.matchAll(/<span\b([^>]*)>/gi)]
      .map(([, tagAttributes]) => tagAttributes)
      .find(tagAttributes => /\bclass\s*=\s*(?:"[^"]*\brepo-language-color\b[^"]*"|'[^']*\brepo-language-color\b[^']*')/i.test(tagAttributes));
    const languageColor = languageColorTag?.match(/\bstyle\s*=\s*(?:"[^"]*background-color\s*:\s*(#[0-9a-f]{6})[^"]*"|'[^']*background-color\s*:\s*(#[0-9a-f]{6})[^']*')/i);
    repos.push({
      slug,
      [field]: value,
      sourceRank: repos.length + 1,
      languageColor: (languageColor?.[1] ?? languageColor?.[2] ?? null)?.toLowerCase() ?? null,
    });
  }

  if (!repos.length) throw new Error("Trending page contains no Trending repositories");
  if (repos.length < 5) throw new Error(`Trending ${period} expected at least 5 repositories, got ${repos.length}`);
  return repos;
}

export function mergeTrendingPeriods(periods) {
  const merged = [];
  const bySlug = new Map();

  for (const period of Object.keys(PERIODS)) {
    const repos = periods?.[period];
    const { field } = PERIODS[period];
    const gainKey = `gain_${period}`;
    const rankKey = `rank_${period}`;
    if (!Array.isArray(repos) || repos.length < 5) {
      throw new Error(`Trending ${period} expected at least 5 repositories`);
    }

    const seen = new Set();
    for (const [index, repo] of repos.entries()) {
      const slug = normalizeSlug(repo?.slug ?? "");
      const gain = repo?.[field];
      if (!Number.isSafeInteger(gain) || gain < 0) throw new Error(`Invalid ${period} star gain for ${slug}`);
      const sourceRank = repo?.sourceRank ?? index + 1;
      if (sourceRank !== index + 1) throw new Error(`Invalid ${period} source rank for ${slug}`);
      const languageColor = repo?.languageColor ?? null;
      if (languageColor !== null && (typeof languageColor !== "string" || !/^#[0-9a-f]{6}$/i.test(languageColor))) {
        throw new Error(`Invalid ${period} language color for ${slug}`);
      }

      const key = slug.toLowerCase();
      if (seen.has(key)) throw new Error(`Duplicate repository in ${period} Trending: ${slug}`);
      seen.add(key);

      const existing = bySlug.get(key);
      if (existing) {
        existing[rankKey] = sourceRank;
        existing[gainKey] = gain;
        existing.languageColors[period] = languageColor?.toLowerCase() ?? null;
        if (existing.languageColor === null && languageColor !== null) existing.languageColor = languageColor.toLowerCase();
      }
      else {
        const added = {
          slug,
          [rankKey]: sourceRank,
          [gainKey]: gain,
          languageColor: languageColor?.toLowerCase() ?? null,
          languageColors: { [period]: languageColor?.toLowerCase() ?? null },
        };
        bySlug.set(key, added);
        merged.push(added);
      }
    }
  }

  const admitted = merged.filter(repository => {
    const exclusion = repositoryExclusion(repository.slug);
    if (exclusion === null) return true;
    console.log(`Excluded trending candidate ${repository.slug} (decided ${exclusion.decidedOn}): ${exclusion.reason}`);
    return false;
  });

  if (admitted.length < 10 || admitted.length > 75) {
    throw new Error(`Trending union size ${admitted.length} is outside 10-75`);
  }
  // An exclusion leaves a hole in the source ranks (the excluded repository
  // held a position on the trending page). The recorder requires every period's
  // ranks to be gapless per snapshot, so renumber the admitted candidates in
  // their original order. 2026-09-05: the first refresh with an exclusion failed
  // in publish with "rank_daily ranks must be gapless per snapshot".
  for (const period of Object.keys(PERIODS)) {
    const rankKey = `rank_${period}`;
    const ranked = admitted.filter(repository => Number.isInteger(repository[rankKey])).sort((a, b) => a[rankKey] - b[rankKey]);
    ranked.forEach((repository, index) => { repository[rankKey] = index + 1; });
  }
  return admitted;
}

class RequestLimitError extends Error {}
class RetryDelayError extends Error {}

const defaultSleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const GITHUB_REQUESTS_PER_REPOSITORY = 11;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_REQUESTS = 75 * GITHUB_REQUESTS_PER_REPOSITORY * DEFAULT_MAX_ATTEMPTS;

function hasCanonicalTags(value, allowed, { field = false } = {}) {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string") || new Set(value).size !== value.length) return false;
  if (field && value.length === 1 && value[0] === "unclassified") return true;
  if (field && (value.length === 0 || value.includes("unclassified"))) return false;
  return value.every((item, index) => allowed.includes(item)
    && (index === 0 || allowed.indexOf(value[index - 1]) < allowed.indexOf(item)));
}

function hasCanonicalClassification(value) {
  return value?.tag_rule_version === TAG_RULE_VERSION
    && hasCanonicalTags(value.field_tags, FIELD_TAG_IDS, { field: true })
    && hasCanonicalTags(value.form_tags, FORM_TAG_IDS);
}

function githubPath(slug, suffix = "") {
  return `/repos/${slug.split("/").map(encodeURIComponent).join("/")}${suffix}`;
}

function boundedDelay(milliseconds, maximum) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds > maximum) {
    throw new RetryDelayError(`Retry delay ${milliseconds}ms exceeds maximum ${maximum}ms`);
  }
  return milliseconds;
}

function retryDelay(response, attempt, maximum) {
  const scheduled = [2000, 8000][attempt];
  if (scheduled === undefined) throw new RetryDelayError(`Retry attempt ${attempt + 1} is outside the bounded schedule`);
  const header = response?.headers?.get("retry-after");
  const requested = header !== null && /^\d+$/.test(header) ? Number(header) * 1000 : 0;
  return boundedDelay(Math.max(scheduled, requested), maximum);
}

function shouldRetry(response) {
  return response.status === 429 || response.status >= 500;
}

function isTimeout(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError";
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function canonicalHash(value) {
  return sha256(Buffer.from(stableJson(value), "utf8"));
}

function createGitHubClient({
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  token = "",
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxRetryDelay = 300000,
  collectionBudget = null,
} = {}) {
  if (typeof fetchImpl !== "function" || typeof sleep !== "function") throw new Error("fetchImpl and sleep must be functions");
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("maxRequests must be a positive integer");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new Error("maxAttempts must be between 1 and 3");
  if (!Number.isSafeInteger(maxRetryDelay) || maxRetryDelay < 0) throw new Error("maxRetryDelay must be a non-negative integer");
  if (collectionBudget !== null && ["admitLogical", "admitAttempt", "admitSleep"].some(method => typeof collectionBudget?.[method] !== "function")) {
    throw new Error("collectionBudget must be an immutable event budget");
  }

  let requestCount = 0;
  return {
    get requestCount() { return requestCount; },
    async request(path) {
      collectionBudget?.admitLogical();
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (requestCount >= maxRequests) throw new RequestLimitError(`GitHub request limit ${maxRequests} exceeded`);
        collectionBudget?.admitAttempt();
        requestCount += 1;
        let response;
        try {
          response = await fetchImpl(`https://api.github.com${path}`, {
            headers: {
              Accept: "application/vnd.github+json",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              "X-GitHub-Api-Version": "2022-11-28",
            },
            signal: AbortSignal.timeout(30_000),
          });
        } catch (error) {
          if (!isTimeout(error)) throw new Error(`GitHub request failed for ${path}`);
          if (attempt + 1 >= maxAttempts) throw new Error(`GitHub request timed out for ${path}`);
          const delay = collectionBudget ? [2000, 8000][attempt] : boundedDelay([2000, 8000][attempt], maxRetryDelay);
          collectionBudget?.admitSleep(delay);
          await sleep(delay);
          continue;
        }
        if (!shouldRetry(response) || attempt + 1 >= maxAttempts) return response;
        const delay = collectionBudget ? [2000, 8000][attempt] : retryDelay(response, attempt, maxRetryDelay);
        collectionBudget?.admitSleep(delay);
        await sleep(delay);
      }
      throw new Error(`GitHub request failed for ${path}`);
    },
  };
}

async function requireGitHubJson(response, path) {
  if (!response?.ok) throw new Error(`GitHub request returned ${response?.status} for ${path}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`Invalid GitHub JSON for ${path}`);
  }
}

function contributorCount(response, contributors, slug) {
  if (contributors.length > 1) throw new Error(`Invalid GitHub contributors for ${slug}`);
  const header = response.headers.get("link");
  if (header === null) return contributors.length;
  const links = header.split(",").map(value => {
    const match = /^\s*<([^>]+)>\s*;\s*rel="([a-z]+)"\s*$/.exec(value);
    if (!match) throw new Error(`Invalid GitHub contributors for ${slug}`);
    return { target: match[1], relation: match[2] };
  });
  const lastLinks = links.filter(link => link.relation === "last");
  if (lastLinks.length !== 1) throw new Error(`Invalid GitHub contributors for ${slug}`);
  let last;
  try {
    last = new URL(lastLinks[0].target);
  } catch {
    throw new Error(`Invalid GitHub contributors for ${slug}`);
  }
  const pageValues = last.searchParams.getAll("page");
  const perPageValues = last.searchParams.getAll("per_page");
  const anonValues = last.searchParams.getAll("anon");
  const pageValue = pageValues[0];
  const page = pageValue !== null && /^\d+$/.test(pageValue) ? Number(pageValue) : NaN;
  if (
    last.protocol !== "https:"
    || last.hostname !== "api.github.com"
    || !last.pathname.endsWith("/contributors")
    || pageValues.length !== 1
    || perPageValues.length !== 1
    || perPageValues[0] !== "1"
    || anonValues.length !== 1
    || anonValues[0] !== "1"
    || !Number.isSafeInteger(page)
    || page < Math.max(1, contributors.length)
  ) {
    throw new Error(`Invalid GitHub contributors for ${slug}`);
  }
  return page;
}

function validTimestamp(value, nullable = false) {
  if (nullable && value === null) return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value.replace(/Z$/, ".000Z");
}

function assertRepoMetadata(value, slug) {
  const counts = [value?.stargazers_count, value?.forks_count, value?.watchers_count, value?.open_issues_count, value?.subscribers_count];
  const topics = value?.topics;
  if (
    typeof value?.full_name !== "string"
    || value.full_name.toLowerCase() !== slug.toLowerCase()
    || (value.description !== null && typeof value.description !== "string")
    || (value.language !== null && typeof value.language !== "string")
    || typeof value.archived !== "boolean"
    || typeof value.fork !== "boolean"
    || typeof value.default_branch !== "string"
    || !value.default_branch
    || /[\u0000-\u001f\u007f]/.test(value.default_branch)
    || !validTimestamp(value.created_at)
    || !validTimestamp(value.updated_at)
    || !validTimestamp(value.pushed_at, true)
    || (value.license !== null && (typeof value.license !== "object" || typeof value.license.spdx_id !== "string" || !value.license.spdx_id))
    || !Array.isArray(topics)
    || topics.some(topic => typeof topic !== "string" || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(topic))
    || counts.some(count => !Number.isSafeInteger(count) || count < 0)
  ) {
    throw new Error(`Invalid GitHub metadata for ${slug}`);
  }
}

function decodeBoundedBase64(value, maximumBytes) {
  if (typeof value !== "string") throw new Error("README content must be base64 text");
  const normalized = value.replace(/[\r\n\t ]/g, "");
  if (!normalized || normalized.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalized)) {
    throw new Error("README content is not canonical base64");
  }
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.length > maximumBytes) throw new Error(`README content exceeds ${maximumBytes} bytes`);
  return bytes;
}

function decodeUtf8Strict(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("README content is not valid UTF-8");
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new Error("README content contains unsupported control characters");
  }
  return text;
}

// Tags come from TypeSafe judgments over the repository's own text rather than from
// keyword matches over its GitHub topics. When the service cannot answer, the caller
// holds the repository and the next scheduled refresh retries it.
async function classifyRepositoryFacts({ slug, description, primary_language, topics, readme }, options) {
  const outcome = await classifyRepositoryWithJev({ slug, description, primary_language, topics, readme },
    { typeSafeClient: options?.typeSafeClient, threshold: options?.classificationThreshold });
  if (outcome.status === "verified") return { classification_status: "verified", ...outcome.tags };
  return { classification_status: "unavailable", ...unavailableClassification() };
}

export async function fetchCanonicalReadme(slug, options = {}) {
  const normalizedSlug = normalizeSlug(slug);
  const client = options.client ?? createGitHubClient(options);
  const apiPath = githubPath(normalizedSlug, "/readme");
  const response = await client.request(apiPath);
  if (response.status === 404) {
    return { status: "absent", path: null, blobSha: null, markdown: null, contentSha256: null };
  }
  const value = await requireGitHubJson(response, apiPath);
  if (
    !["base64", "none"].includes(value?.encoding)
    || typeof value.path !== "string"
    || !value.path
    || value.path.startsWith("/")
    || value.path.includes("\0")
    || typeof value.content !== "string"
    || !/^[a-f0-9]{40}$/.test(value.sha ?? "")
  ) {
    throw new Error(`Invalid canonical README metadata for ${normalizedSlug}`);
  }
  let contentsBytes;
  if (value.encoding === "none") {
    if (value.content !== "" || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > MAX_README_BYTES) {
      throw new Error(`Invalid canonical README metadata for ${normalizedSlug}`);
    }
    contentsBytes = null;
  } else {
    try {
      contentsBytes = decodeBoundedBase64(value.content, MAX_README_BYTES);
    } catch {
      throw new Error(`Invalid canonical README metadata for ${normalizedSlug}`);
    }
  }
  const blobPath = githubPath(normalizedSlug, `/git/blobs/${value.sha}`);
  const blobResponse = await client.request(blobPath);
  const blob = await requireGitHubJson(blobResponse, blobPath);
  if (blob?.sha !== value.sha || blob?.encoding !== "base64" || typeof blob.content !== "string") {
    throw new Error(`Canonical README blob identity is invalid for ${normalizedSlug}`);
  }
  let bytes;
  try {
    bytes = decodeBoundedBase64(blob.content, MAX_README_BYTES);
  } catch {
    throw new Error(`Canonical README blob identity is invalid for ${normalizedSlug}`);
  }
  if (contentsBytes
    ? (!bytes.equals(contentsBytes) || sha256(bytes) !== sha256(contentsBytes))
    : (blob.size !== value.size || bytes.length !== value.size)) {
    throw new Error(`Canonical README blob identity is invalid for ${normalizedSlug}`);
  }
  return {
    status: "present",
    path: value.path,
    blobSha: value.sha,
    markdown: decodeUtf8Strict(bytes),
    contentSha256: sha256(bytes),
  };
}

function validateProductionManifestLineage(context, status, sha) {
  const parentless = context.parentSnapshotId === null;
  if ((status === "verified_v1") === parentless) {
    throw new Error("Frozen production manifest lineage is invalid");
  }
  if (status === "verified_404" ? sha !== null : !/^[a-f0-9]{64}$/.test(sha ?? "")) {
    throw new Error("Frozen production manifest evidence is invalid");
  }
}

function nullableOrdinal(value, name) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${name}`);
  return value;
}

function nullableGain(value, name) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${name}`);
  return value;
}

export async function fetchRepositoryFacts(slug, options = {}) {
  const normalizedSlug = normalizeSlug(slug);
  const client = options.client ?? createGitHubClient(options);
  const repositoryPath = githubPath(normalizedSlug);
  const repositoryResponse = await client.request(repositoryPath);
  const metadata = await requireGitHubJson(repositoryResponse, repositoryPath);
  assertRepoMetadata(metadata, normalizedSlug);

  const contributorsPath = `${githubPath(normalizedSlug, "/contributors")}?anon=1&per_page=1`;
  const contributorsResponse = await client.request(contributorsPath);
  const contributorValues = await requireGitHubJson(contributorsResponse, contributorsPath);
  if (!Array.isArray(contributorValues)) throw new Error(`Invalid GitHub contributors for ${normalizedSlug}`);
  const contributors = contributorCount(contributorsResponse, contributorValues, normalizedSlug);
  if (!Number.isSafeInteger(contributors) || contributors < 0) throw new Error(`Invalid GitHub contributors for ${normalizedSlug}`);

  const headPath = githubPath(normalizedSlug, `/commits/${encodeURIComponent(metadata.default_branch)}`);
  const headResponse = await client.request(headPath);
  const head = await requireGitHubJson(headResponse, headPath);
  if (!/^[a-f0-9]{40}$/.test(head?.sha ?? "")) throw new Error(`Invalid default branch HEAD for ${normalizedSlug}`);

  const readme = await fetchCanonicalReadme(normalizedSlug, { ...options, client });
  const readmeVariants = await fetchReadmeVariants(normalizedSlug, head.sha, readme, { ...options, client });
  const [owner, name] = normalizedSlug.split("/");
  const source = options.source ?? {};
  const ranks = {
    rank_daily: nullableOrdinal(source.rank_daily, "daily source rank"),
    rank_weekly: nullableOrdinal(source.rank_weekly, "weekly source rank"),
    rank_monthly: nullableOrdinal(source.rank_monthly, "monthly source rank"),
  };
  const gains = {
    gain_daily: nullableGain(source.gain_daily, "daily gain"),
    gain_weekly: nullableGain(source.gain_weekly, "weekly gain"),
    gain_monthly: nullableGain(source.gain_monthly, "monthly gain"),
  };
  const languageColors = Object.fromEntries(["daily", "weekly", "monthly"].map(period => {
    const value = source.languageColors?.[period]
      ?? (period === "daily" && source.languageColors === undefined ? source.languageColor : null)
      ?? null;
    if (value !== null && (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value))) {
      throw new Error(`Invalid language color for ${normalizedSlug}`);
    }
    return [period, value?.toLowerCase() ?? null];
  }));
  const selectedColorPeriod = ["daily", "weekly", "monthly"].find(period => languageColors[period] !== null) ?? null;
  const languageColor = selectedColorPeriod === null ? null : languageColors[selectedColorPeriod];
  const displayRank = options.displayRank ?? null;
  if (displayRank !== null && (!Number.isSafeInteger(displayRank) || displayRank < 1)) {
    throw new Error(`Invalid display rank for ${normalizedSlug}`);
  }

  const repositorySourceFacts = {
    archived: metadata.archived,
    created_at: metadata.created_at,
    default_branch: metadata.default_branch,
    description: metadata.description,
    forks: metadata.forks_count,
    is_fork: metadata.fork,
    license_spdx: metadata.license?.spdx_id ?? null,
    open_issues_and_pull_requests: metadata.open_issues_count,
    primary_language: metadata.language,
    pushed_at: metadata.pushed_at,
    stars: metadata.stargazers_count,
    subscribers: metadata.subscribers_count,
    watchers_count: metadata.watchers_count,
    topics: [...metadata.topics],
    updated_at: metadata.updated_at,
  };
  const repositoryFacts = {
    ...repositorySourceFacts,
    contributors,
    default_branch_head_sha: head.sha,
    language_color: languageColor,
  };
  const display = { display_rank: displayRank, display_slug: `${owner} / ${name}` };
  const tags = await classifyRepositoryFacts({
    slug: normalizedSlug,
    description: repositoryFacts.description,
    primary_language: repositoryFacts.primary_language,
    topics: repositoryFacts.topics,
    readme: readme.markdown,
  }, options);
  const readmeFacts = {
    readme_blob_sha: readme.blobSha,
    readme_content_sha256: readme.contentSha256,
    readme_locale: readme.path === null ? null : inferReadmeLocale(readme.path),
    readme_path: readme.path,
    readme_status: readme.status,
    readme_variants: readmeVariants,
  };
  const provenance = {
    repository: {
      api_path: repositoryPath,
      fact_sha256: canonicalHash(repositorySourceFacts),
    },
    contributors: {
      api_path: contributorsPath,
      fact_sha256: canonicalHash({ contributors }),
    },
    default_branch_head: {
      api_path: headPath,
      fact_sha256: canonicalHash({ sha: head.sha }),
    },
    readme: {
      api_path: githubPath(normalizedSlug, "/readme"),
      blob_api_path: readme.blobSha === null ? null : githubPath(normalizedSlug, `/git/blobs/${readme.blobSha}`),
      status: readme.status,
      path: readme.path,
      blob_sha: readme.blobSha,
      content_sha256: readme.contentSha256,
      locale: readmeFacts.readme_locale,
      variant_tree_api_path: readme.status === "present" ? githubPath(normalizedSlug, `/git/trees/${head.sha}`) : null,
      variants: readmeVariants,
    },
    trending: {
      ...Object.fromEntries(["daily", "weekly", "monthly"].map(period => [period, {
        source_path: `/trending?since=${period}`,
        rank: ranks[`rank_${period}`],
        gain: gains[`gain_${period}`],
        language_color: languageColors[period],
        fact_sha256: canonicalHash({
          rank: ranks[`rank_${period}`],
          gain: gains[`gain_${period}`],
          language_color: languageColors[period],
        }),
      }])),
      language_color_selection: {
        rule: "daily_then_weekly_then_monthly",
        selected_period: selectedColorPeriod,
        value: languageColor,
      },
    },
  };

  const result = {
    archived: repositoryFacts.archived,
    contributors: repositoryFacts.contributors,
    created_at: repositoryFacts.created_at,
    default_branch: repositoryFacts.default_branch,
    default_branch_head_sha: repositoryFacts.default_branch_head_sha,
    description: repositoryFacts.description,
    display_rank: display.display_rank,
    classification_status: tags.classification_status,
    display_slug: display.display_slug,
    field_tags: tags.field_tags,
    forks: repositoryFacts.forks,
    form_tags: tags.form_tags,
    gain_daily: gains.gain_daily,
    gain_monthly: gains.gain_monthly,
    gain_weekly: gains.gain_weekly,
    is_fork: repositoryFacts.is_fork,
    language_color: repositoryFacts.language_color,
    license_spdx: repositoryFacts.license_spdx,
    open_issues_and_pull_requests: repositoryFacts.open_issues_and_pull_requests,
    primary_language: repositoryFacts.primary_language,
    provenance,
    readme_blob_sha: readmeFacts.readme_blob_sha,
    readme_content_sha256: readmeFacts.readme_content_sha256,
    readme_locale: readmeFacts.readme_locale,
    readme_path: readmeFacts.readme_path,
    readme_status: readmeFacts.readme_status,
    readme_variants: readmeFacts.readme_variants,
    pushed_at: repositoryFacts.pushed_at,
    rank_daily: ranks.rank_daily,
    rank_monthly: ranks.rank_monthly,
    rank_weekly: ranks.rank_weekly,
    slug: normalizedSlug,
    stars: repositoryFacts.stars,
    subscribers: repositoryFacts.subscribers,
    tag_rule_version: TAG_RULE_VERSION,
    topics: repositoryFacts.topics,
    updated_at: repositoryFacts.updated_at,
    watchers_count: repositoryFacts.watchers_count,
  };
  if (options.includeReadmeBody === true) result.readme_markdown = readme.markdown;
  return result;
}

async function fetchLatestRelease(slug, { client }) {
  const apiPath = githubPath(slug, "/releases/latest");
  const response = await client.request(apiPath);
  if (response.status === 404) return null;
  const value = await requireGitHubJson(response, apiPath);
  if (!validTimestamp(value?.published_at)) throw new Error(`Invalid latest GitHub release for ${slug}`);
  return value.published_at.slice(0, 10);
}

const FACT_CONCURRENCY = 6;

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

export async function enrichTrendingRepositories(discovered, {
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  token = "",
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxRetryDelay = 300000,
  collectionBudget = null,
  includeLatestRelease = true,
  includeReadmeBody = false,
  concurrency = 1,
} = {}) {
  if (!Array.isArray(discovered) || discovered.length < 10 || discovered.length > 75) {
    throw new Error("Discovered repositories must contain 10-75 entries");
  }
  const client = createGitHubClient({ fetchImpl, sleep, token, maxRequests, maxAttempts, maxRetryDelay, collectionBudget });
  const requestsPerRepository = includeLatestRelease ? GITHUB_REQUESTS_PER_REPOSITORY : GITHUB_REQUESTS_PER_REPOSITORY - 1;
  const requiredRequests = discovered.length * requestsPerRepository * maxAttempts;
  if (maxRequests < requiredRequests) {
    throw new RequestLimitError(`GitHub request budget ${maxRequests} requires at least ${requiredRequests} for ${discovered.length} repositories`);
  }
  const seen = new Set();
  const normalized = discovered.map((discoveredRepo, index) => {
    const slug = normalizeSlug(discoveredRepo?.slug ?? "");
    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate discovered repository: ${slug}`);
    seen.add(key);
    return { discoveredRepo, slug, key, index };
  });
  const latestReleases = new Map();
  const repos = await mapWithConcurrency(normalized, concurrency, async ({ discoveredRepo, slug, key, index }) => {
    try {
      const facts = await fetchRepositoryFacts(slug, {
        client,
        source: discoveredRepo,
        displayRank: index + 1,
        includeReadmeBody,
      });
      if (includeLatestRelease) latestReleases.set(key, await fetchLatestRelease(slug, { client }));
      return facts;
    } catch (error) {
      if (error instanceof RequestLimitError || error instanceof RetryDelayError) throw error;
      throw new Error(`GitHub metadata unavailable for ${slug}`);
    }
  });
  Object.defineProperty(repos, "requestCount", { value: client.requestCount, enumerable: false });
  Object.defineProperty(repos, "latestReleases", { value: latestReleases, enumerable: false });
  return repos;
}

export function buildFrozenFactsEnvelope({
  context,
  inputSourceSha,
  hydrationSourceSha,
  productionManifestStatus,
  productionManifestSha256,
  repositories,
  readmes,
  trendingSourceSha256,
  budgetReceipt,
}) {
  validateRunContext(context);
  if (!/^[a-f0-9]{40}$/.test(inputSourceSha ?? "")) throw new Error("Frozen facts source SHA is invalid");
  if (!/^[a-f0-9]{40}$/.test(hydrationSourceSha ?? "")) throw new Error("Frozen facts hydration source SHA is invalid");
  if (!["verified_v0", "verified_v1", "verified_404"].includes(productionManifestStatus)) {
    throw new Error("Frozen production manifest evidence is invalid");
  }
  validateProductionManifestLineage(context, productionManifestStatus, productionManifestSha256);
  if (context.parentSnapshotId !== null && context.parentSourceSha !== hydrationSourceSha) {
    throw new Error("Frozen facts hydration source does not match run lineage");
  }
  if (!Array.isArray(repositories) || repositories.length < 10 || repositories.length > 75) {
    throw new Error("Frozen facts require 10-75 repositories");
  }
  if (!readmes || Array.isArray(readmes) || typeof readmes !== "object") throw new Error("Frozen README set is invalid");
  if (!trendingSourceSha256 || Object.keys(trendingSourceSha256).sort().join("\0") !== Object.keys(PERIODS).sort().join("\0")
      || Object.values(trendingSourceSha256).some(value => !/^[a-f0-9]{64}$/.test(value))) {
    throw new Error("Frozen Trending source hashes are invalid");
  }
  if (!budgetReceipt || Object.keys(budgetReceipt).sort().join("\0") !== ["eventDeadlineEpochMs", "httpAttempts", "logicalRequests", "originEpochMs"].sort().join("\0")
      || Object.values(budgetReceipt).some(value => !Number.isSafeInteger(value) || value < 0)
      || budgetReceipt.eventDeadlineEpochMs !== budgetReceipt.originEpochMs + 15 * 60_000) {
    throw new Error("Frozen facts budget receipt is invalid");
  }
  const activeSlugs = [];
  const seen = new Set();
  for (const repository of repositories) {
    const slug = normalizeSlug(repository?.slug ?? "");
    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error("Frozen facts contain a duplicate repository");
    seen.add(key);
    activeSlugs.push(key);
    const readme = readmes[key];
    if (!readme || Array.isArray(readme) || typeof readme !== "object"
        || Object.keys(readme).sort().join("\0") !== ["blobSha", "contentSha256", "markdown", "path"].sort().join("\0")) {
      throw new Error("Frozen README set does not match active repositories");
    }
    const absent = repository.readme_status === "absent";
    if (absent) {
      if (readme.path !== null || readme.blobSha !== null || readme.contentSha256 !== null || readme.markdown !== null
          || repository.readme_locale !== null || !isReadmeVariantSet(repository.readme_variants, null) || repository.readme_variants.length !== 0) {
        throw new Error("Frozen README absence identity is invalid");
      }
    } else if (repository.readme_status !== "present"
        || readme.path !== repository.readme_path
        || readme.blobSha !== repository.readme_blob_sha
        || readme.contentSha256 !== repository.readme_content_sha256
        || repository.readme_locale !== inferReadmeLocale(repository.readme_path)
        || !isReadmeVariantSet(repository.readme_variants, repository.readme_path)
        || typeof readme.markdown !== "string"
        || sha256(Buffer.from(readme.markdown, "utf8")) !== readme.contentSha256) {
      throw new Error("Frozen README identity does not match canonical facts");
    }
  }
  if (Object.keys(readmes).length !== seen.size || Object.keys(readmes).some(slug => !seen.has(slug))) {
    throw new Error("Frozen README set does not match active repositories");
  }
  activeSlugs.sort();
  const runContextSha256 = canonicalHash(context);
  const sourceSetSha256 = canonicalHash({
    input_source_sha: inputSourceSha,
    hydration_source_sha: hydrationSourceSha,
    production_manifest_status: productionManifestStatus,
    production_manifest_sha256: productionManifestSha256,
    run_context_sha256: runContextSha256,
    trending_source_sha256: trendingSourceSha256,
  });
  return {
    version: 1,
    snapshotId: context.snapshotId,
    observedAtUtc: context.observedAtUtc,
    observedAtKst: context.observedAtKst,
    statsDate: context.statsDateKst,
    parentSnapshotId: context.parentSnapshotId,
    inputSourceSha,
    hydrationSourceSha,
    productionManifestStatus,
    productionManifestSha256,
    runContextSha256,
    trendingSourceSha256: { ...trendingSourceSha256 },
    sourceSetSha256,
    activeSetSha256: canonicalHash(activeSlugs),
    factsSha256: canonicalHash({
      snapshot_id: context.snapshotId,
      input_source_sha: inputSourceSha,
      repositories,
    }),
    repositories,
    readmes,
    budgetReceipt: { ...budgetReceipt },
  };
}

// The transactional workflow uses this boundary after canonical facts and
// before paid LLM enrichment. Keeping it separate from the legacy page updater
// keeps the existing local/check command side-effect free until Task 6 owns
// candidate promotion wiring.
export async function collectTrendingFactsAndEvents(discovered, {
  factOptions = {},
  eventOptions = {},
  collectionContext,
} = {}) {
  if (!isEventCollectionContext(collectionContext)) throw new Error("An immutable event collection context is required");
  if (["maxRequests", "maxAttempts", "maxRetryDelay"].some(key => Number.isFinite(factOptions[key]))) {
    throw new Error("Transactional fact collection rejects numeric overrides");
  }
  const facts = await enrichTrendingRepositories(discovered, { ...factOptions, collectionBudget: collectionContext.budget });
  const events = await collectRepositoryEvents(facts, { ...eventOptions, collectionContext });
  return { facts, events };
}

export function buildTrendNote(repo) {
  const gains = [
    ["일간", repo.gain_daily],
    ["주간", repo.gain_weekly],
    ["월간", repo.gain_monthly],
  ].filter(([, value]) => Number.isInteger(value));
  const movement = gains
    .map(([label, value]) => `${label} +${value.toLocaleString("ko-KR")}`)
    .join(" · ");
  return [movement, repo.membership_status === "reentered" ? "재진입" : null]
    .filter(Boolean)
    .join(" · ");
}

// Placeholder tokens are matched case-sensitively: "todo" is an ordinary Spanish
// word (2026-09-03 run 33692856720 rejected a valid Spanish summary), while the
// generic phrases stay case-insensitive.
const PLACEHOLDER_TOKEN_RE = /\bTODO\b|\bTBD\b/;
const GENERIC_PHRASE_RE = /placeholder|확인\s*필요|자동\s*요약|구체적인\s*설치\s*및\s*사용\s*절차는\s*저장소\s*README\s*원문을\s*확인한다|README(?:를|에서|\s*원문을)?\s*(?:확인|참고)/i;
function isPlaceholderOrGenericText(text) {
  return PLACEHOLDER_TOKEN_RE.test(text) || GENERIC_PHRASE_RE.test(text);
}

function validDetailedContent(value) {
  return value && !Array.isArray(value) && typeof value === "object"
    && Object.keys(value).length === SUMMARY_FIELDS.length
    && SUMMARY_FIELDS.every(field => typeof value[field] === "string" && value[field].trim())
    && !SUMMARY_FIELDS.some(field => isPlaceholderOrGenericText(value[field]));
}

function validSummaryBundle(value) {
  return value && !Array.isArray(value) && typeof value === "object"
    && exactObjectKeys(value, SUMMARY_LOCALES)
    && SUMMARY_LOCALES.every(locale => validDetailedContent(value[locale]));
}

// The variant detector reads only the canonical README's own directory, so the tree it needs is that
// directory's, reached by a non-recursive walk from the commit's root tree. A recursive listing of the
// whole repository was the previous source and GitHub truncates it for large trees (llvm/llvm-project
// entered Trending on 2026-09-07 and every refresh failed on "README variant tree is truncated"); a
// single directory is never that large in practice, and if it ever is the detector still fails closed.
async function fetchReadmeDirectoryTree(client, normalizedSlug, headSha, canonicalPath) {
  const directory = canonicalPath.includes("/") ? canonicalPath.slice(0, canonicalPath.lastIndexOf("/")) : "";
  let treePath = githubPath(normalizedSlug, `/git/trees/${headSha}`);
  let tree = await requireGitHubJson(await client.request(treePath), treePath);
  // A listing that already names entries under the directory (a recursive tree) is complete as is.
  const listsDirectory = Array.isArray(tree?.tree) && directory
    && tree.tree.some(item => item && typeof item.path === "string" && item.path.startsWith(`${directory}/`));
  if (listsDirectory) return tree;
  for (const segment of directory ? directory.split("/") : []) {
    if (!tree || !Array.isArray(tree.tree)) throw new Error("README variant tree is invalid");
    if (tree.truncated !== false) throw new Error("README variant tree is truncated");
    const entry = tree.tree.find(item => item && item.type === "tree" && item.path === segment && /^[a-f0-9]{40}$/.test(item.sha ?? ""));
    if (!entry) throw new Error(`README variant directory is missing for ${normalizedSlug}`);
    treePath = githubPath(normalizedSlug, `/git/trees/${entry.sha}`);
    tree = await requireGitHubJson(await client.request(treePath), treePath);
  }
  if (!tree || !Array.isArray(tree.tree)) throw new Error("README variant tree is invalid");
  // Entries of a subtree are named relative to it; the detector compares full paths.
  return { truncated: tree.truncated, tree: tree.tree.map(item => (item && typeof item.path === "string" && directory ? { ...item, path: `${directory}/${item.path}` } : item)) };
}

export async function fetchReadmeVariants(slug, headSha, canonicalReadme, options = {}) {
  const normalizedSlug = normalizeSlug(slug);
  if (!/^[a-f0-9]{40}$/.test(headSha ?? "")) throw new Error(`Invalid default branch HEAD for ${normalizedSlug}`);
  if (canonicalReadme?.status !== "present" || typeof canonicalReadme.path !== "string") return [];
  const client = options.client ?? createGitHubClient(options);
  const tree = await fetchReadmeDirectoryTree(client, normalizedSlug, headSha, canonicalReadme.path);
  const detected = detectReadmeVariantPaths(canonicalReadme.path, tree);
  const variants = [];
  for (const variant of detected) {
    const blobPath = githubPath(normalizedSlug, `/git/blobs/${variant.blobSha}`);
    const blobResponse = await client.request(blobPath);
    const blob = await requireGitHubJson(blobResponse, blobPath);
    if (blob?.sha !== variant.blobSha || blob?.encoding !== "base64" || typeof blob.content !== "string") {
      throw new Error(`README variant blob identity is invalid for ${normalizedSlug}`);
    }
    let bytes;
    try { bytes = decodeBoundedBase64(blob.content, MAX_README_BYTES); }
    catch { throw new Error(`README variant blob identity is invalid for ${normalizedSlug}`); }
    decodeUtf8Strict(bytes);
    variants.push({
      locale: variant.locale,
      path: variant.path,
      blob_sha: variant.blobSha,
      content_sha256: sha256(bytes),
    });
  }
  return variants;
}

function exactObjectKeys(value, keys) {
  return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function frozenSourceMatchesFact(source, fact) {
  if (!source || Array.isArray(source) || typeof source !== "object"
      || !isSupportedSummaryProducer(Object.fromEntries(SUMMARY_PRODUCER_KEYS.map(key => [key, source[key]])))
      || source.schema_version !== ENRICHMENT_SCHEMA_VERSION
      || source.prompt_schema_version !== SUMMARY_PROMPT_SCHEMA_VERSION
      || source.slug !== fact.slug.toLowerCase() || source.translation_applicable !== false) return false;
  if (fact.readme_status === "present") {
    return exactObjectKeys(source, SUMMARY_SOURCE_KEYS)
      && source.kind === "readme" && source.path === fact.readme_path
      && source.blob_sha === fact.readme_blob_sha && source.content_sha256 === fact.readme_content_sha256;
  }
  return false;
}

function reusableSummaryEntry(value, fact) {
  const source = value?.source;
  if (!validDetailedContent(value?.content) || !validSummaryBundle(value?.summaries)
      || JSON.stringify(value.content) !== JSON.stringify(value.summaries.en)
      || !source || Array.isArray(source) || typeof source !== "object") return false;
  return frozenSourceMatchesFact(source, fact);
}

function renderRepositoryFacts(facts, summaryCache, context, latestReleases, statuses = new Map()) {
  const { snapshotId, observedAtUtc: generatedAt, statsDateKst: statsDate } = context;
  const summaries = new Map(Object.entries(summaryCache).map(([slug, value]) => [slug.toLowerCase(), value]));
  return facts.map(fact => {
    const gains = Object.fromEntries(["daily", "weekly", "monthly"]
      .map(period => [`stars_${period}`, fact[`gain_${period}`]])
      .filter(([, value]) => value !== null));
    const enrichment = statuses.get(fact.slug.toLowerCase()) ?? { status: "verified" };
    const admission = fact.classification_status === "unavailable"
      ? { status: "held", held_reason: "request_failed" }
      : enrichment;
    const held = admission.status === "held";
    const cached = held ? null : summaries.get(fact.slug.toLowerCase());
    if (!held && !reusableSummaryEntry(cached, fact)) {
      throw new Error(`Detailed enrichment is unavailable for ${fact.slug}`);
    }
    const content = held ? null : cached.content;
    const starsNote = buildTrendNote(fact);
    return {
      slug: fact.slug,
      latest_release: latestReleases.get(fact.slug.toLowerCase()) ?? null,
      name: fact.display_slug,
      desc: fact.description ?? "",
      lang: fact.primary_language ?? "",
      topics: fact.topics,
      rank_daily: fact.rank_daily,
      rank_weekly: fact.rank_weekly,
      rank_monthly: fact.rank_monthly,
      tag_rule_version: fact.tag_rule_version,
      field_tags: [...fact.field_tags],
      form_tags: [...fact.form_tags],
      stars: fact.stars,
      forks: fact.forks,
      ...gains,
      color: fact.language_color ?? "#8b949e",
      summary_status: admission.status,
      ...(held ? { held_reason: admission.held_reason } : {}),
      summary: held ? null : Object.fromEntries(SUMMARY_FIELDS.map(field => [field, content[field]])),
      summaries: held ? null : Object.fromEntries(SUMMARY_LOCALES.map(locale => [locale, { ...cached.summaries[locale] }])),
      detail: held ? null : { ...Object.fromEntries(SUMMARY_FIELDS.map(field => [field, content[field]])), stars_note: starsNote },
      issues: fact.open_issues_and_pull_requests,
      contributors: fact.contributors,
      pushed_at: fact.pushed_at?.slice(0, 10) ?? null,
      readme_path: fact.readme_path,
      readme_blob_sha: fact.readme_blob_sha,
      readme_content_sha256: fact.readme_content_sha256,
      readme_locale: fact.readme_locale,
      readme_variants: fact.readme_variants,
      default_branch_head_sha: fact.default_branch_head_sha,
      _snapshot_id: snapshotId,
      _generated_at: generatedAt,
      _stats_date: statsDate,
    };
  });
}

const REPOS_START = "// GENERATED:TRENDING-REPOS:START";
const REPOS_END = "// GENERATED:TRENDING-REPOS:END";
const DATE_START = "<!-- GENERATED:TRENDING-DATE:START -->";
const DATE_END = "<!-- GENERATED:TRENDING-DATE:END -->";
const NOSCRIPT_START = "<!-- GENERATED:TRENDING-NOSCRIPT:START -->";
const NOSCRIPT_END = "<!-- GENERATED:TRENDING-NOSCRIPT:END -->";
const JSONLD_START = "<!-- GENERATED:TRENDING-JSONLD:START -->";
const JSONLD_END = "<!-- GENERATED:TRENDING-JSONLD:END -->";
const NOSCRIPT_DESC_LIMIT = 160;

function assertValidDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  const date = match && new Date(`${value}T00:00:00Z`);
  if (
    !match
    || Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== Number(match[1])
    || date.getUTCMonth() + 1 !== Number(match[2])
    || date.getUTCDate() !== Number(match[3])
  ) {
    throw new Error("statsDate must be a valid YYYY-MM-DD date");
  }
}

function markedRegion(value, start, end, name) {
  const starts = value.split(start).length - 1;
  const ends = value.split(end).length - 1;
  if (starts !== 1 || ends !== 1) throw new Error(`Expected exactly one ${name} marker pair`);
  const from = value.indexOf(start);
  const to = value.indexOf(end, from + start.length);
  if (to < from) throw new Error(`Invalid ${name} marker order`);
  return { from, to: to + end.length, bodyFrom: from + start.length, bodyTo: to };
}

function replaceMarkedRegion(value, start, end, name, body) {
  const region = markedRegion(value, start, end, name);
  return `${value.slice(0, region.bodyFrom)}\n${body}\n${value.slice(region.bodyTo)}`;
}

export function parsePageRepos(page) {
  const region = markedRegion(page, REPOS_START, REPOS_END, "REPOS");
  const body = page.slice(region.bodyFrom, region.bodyTo).trim();
  const match = /^const REPOS = (\[[\s\S]*\]);$/.exec(body);
  if (!match) throw new Error("Generated REPOS region is malformed");
  const repos = JSON.parse(match[1]);
  if (!Array.isArray(repos)) throw new Error("Generated REPOS value must be an array");
  return repos;
}

function pageRunIdentity(repos) {
  const first = repos[0];
  const snapshotId = first?._snapshot_id;
  const generatedAt = first?._generated_at;
  const statsDate = first?._stats_date;
  if (
    typeof snapshotId !== "string"
    || !/^\d{14}-[a-f0-9]{16}$/.test(snapshotId)
    || typeof generatedAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(generatedAt)
    || new Date(generatedAt).toISOString() !== generatedAt
    || snapshotId.slice(0, 14) !== generatedAt.replace(/\D/g, "").slice(0, 14)
  ) {
    throw new Error("Published repositories must share a valid run context identity");
  }
  return { snapshotId, generatedAt, statsDate };
}

function assertCompleteSummary(repo, { snapshotId, generatedAt, statsDate }) {
  const slug = normalizeSlug(repo?.slug ?? "");
  if (repo.slug !== slug) throw new Error(`Published ${slug} must use a normalized slug`);
  if (
    repo._snapshot_id !== snapshotId
    || repo._generated_at !== generatedAt
    || repo._stats_date !== statsDate
  ) throw new Error(`Published ${slug} has the wrong run context identity`);
  const counts = [repo?.stars, repo?.forks, repo?.issues, repo?.contributors];
  if (
    typeof repo?.name !== "string"
    || !repo.name.trim()
    || typeof repo.desc !== "string"
    || typeof repo.lang !== "string"
    || !Array.isArray(repo.topics)
    || repo.topics.some(topic => typeof topic !== "string" || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(topic))
    || typeof repo.color !== "string"
    || !/^#[0-9a-f]{6}$/i.test(repo.color)
    || counts.some(value => !Number.isSafeInteger(value) || value < 0)
  ) {
    throw new Error(`Published ${slug} must have a valid UI schema`);
  }
  const gains = Object.values(PERIODS)
    .map(({ field }) => repo[field])
    .filter(value => value !== undefined);
  if (!gains.length || gains.some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`Published ${slug} must have at least one valid period gain`);
  }
  if (repo.summary_status === "held") {
    if (repo.summary !== null || repo.summaries !== null || repo.detail !== null || !HELD_REASONS.includes(repo.held_reason)) {
      throw new Error(`Published ${slug} is held and must not carry a summary`);
    }
    if (!hasCanonicalClassification(repo)) throw new Error("Published repository classification is invalid");
    return slug;
  }
  if (repo.summary_status !== undefined && !["verified", "retained"].includes(repo.summary_status)) {
    throw new Error(`Published ${slug} has an invalid summary status`);
  }
  const complete = [
    ...SUMMARY_FIELDS.map(field => repo?.summary?.[field]),
    ...SUMMARY_FIELDS.map(field => repo?.detail?.[field]),
    repo?.detail?.stars_note,
  ].every(value => typeof value === "string" && value.trim());
  if (!complete) throw new Error(`Published ${slug} must have a complete summary and detail`);
  if (!hasCanonicalClassification(repo)) throw new Error("Published repository classification is invalid");
  return slug;
}

function assertUniqueCacheKeys(cache) {
  const seen = new Set();
  for (const slug of Object.keys(cache)) {
    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate summary cache key: ${slug}`);
    seen.add(key);
  }
}

function inlineJson(value) {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
}

// Mirrors the page's own esc() helper so the static list escapes exactly what the
// client-side cards escape.
function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Crawlers and unfurlers read the static list, so a long description is cut back to a
// word boundary near NOSCRIPT_DESC_LIMIT rather than mid-word.
function shortDescription(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= NOSCRIPT_DESC_LIMIT) return text;
  const clipped = text.slice(0, NOSCRIPT_DESC_LIMIT);
  const boundary = clipped.lastIndexOf(" ");
  return `${(boundary > 0 ? clipped.slice(0, boundary) : clipped).trimEnd()}…`;
}

export function renderNoscriptList(repos) {
  const items = repos.map(repo => {
    const description = shortDescription(repo.desc);
    const link = `<a href="https://github.com/${escapeHtml(repo.slug)}" rel="noopener">${escapeHtml(repo.name)}</a>`;
    return `<li>${link}${description ? ` — ${escapeHtml(description)}` : ""}</li>`;
  });
  return `<ol class="noscript-list">\n${items.join("\n")}\n</ol>`;
}

export function renderItemListJsonLd(repos) {
  const value = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "GITHUB INSIGHT — Trending repositories",
    itemListOrder: "https://schema.org/ItemListOrderAscending",
    numberOfItems: repos.length,
    itemListElement: repos.map((repo, index) => ({
      "@type": "ListItem",
      position: index + 1,
      url: `https://github.com/${repo.slug}`,
      name: repo.name,
    })),
  }).replaceAll("</", "<\\/");
  return `<script type="application/ld+json">${value}</script>`;
}

function validateSnapshotPair(page, summaryCacheText, statsDate) {
  assertValidDate(statsDate);
  const repos = parsePageRepos(page);
  if (repos.length < 10 || repos.length > 75) throw new Error("Final snapshot must contain 10-75 repositories");
  const identity = pageRunIdentity(repos);
  if (identity.statsDate !== statsDate) throw new Error("Published repositories have the wrong stats date");
  const cache = JSON.parse(summaryCacheText);
  if (!cache || Array.isArray(cache) || typeof cache !== "object") throw new Error("Summary cache must be an object");
  assertUniqueCacheKeys(cache);
  const cachedBySlug = new Map(Object.entries(cache).map(([slug, value]) => [slug.toLowerCase(), value]));
  const seen = new Set();
  for (const repo of repos) {
    const slug = assertCompleteSummary(repo, identity);
    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate published repository: ${slug}`);
    seen.add(key);
    if (repo.summary_status === "held") {
      if (cachedBySlug.has(key)) throw new Error(`Held ${slug} must not have a summary cache entry`);
      continue;
    }
    const cached = cachedBySlug.get(key);
    const detail = Object.fromEntries(SUMMARY_FIELDS.map(field => [field, repo.detail[field]]));
    if (!cached || JSON.stringify(cached.content) !== JSON.stringify(detail) || !cached.source || typeof cached.source !== "object") {
      throw new Error(`Summary cache does not match published ${slug}`);
    }
  }
  const dateRegion = markedRegion(page, DATE_START, DATE_END, "date");
  const dateBody = page.slice(dateRegion.bodyFrom, dateRegion.bodyTo).trim();
  if (dateBody !== `<time id="lastUpdated" datetime="${statsDate}">${statsDate} (Asia/Seoul)</time>`) {
    throw new Error("Generated update date is malformed");
  }
  return repos;
}

export function createPageSnapshot({ page, summaryCache, repos, statsDate }) {
  if (typeof page !== "string" || !Array.isArray(repos)) throw new Error("Page and repositories are required");
  if (repos.length < 10 || repos.length > 75) throw new Error("Final snapshot must contain 10-75 repositories");
  assertValidDate(statsDate);
  if (!summaryCache || Array.isArray(summaryCache) || typeof summaryCache !== "object") {
    throw new Error("Summary cache must be an object");
  }
  assertUniqueCacheKeys(summaryCache);

  const nextCache = { ...summaryCache };
  const cacheKeys = new Map(Object.keys(nextCache).map(slug => [slug.toLowerCase(), slug]));
  const identity = pageRunIdentity(repos);
  if (identity.statsDate !== statsDate) throw new Error("Published repositories have the wrong stats date");
  const seen = new Set();
  for (const repo of repos) {
    const slug = assertCompleteSummary(repo, identity);
    const key = slug.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate published repository: ${slug}`);
    seen.add(key);
    if (repo.summary_status === "held") {
      const heldKey = cacheKeys.get(key);
      if (heldKey !== undefined) delete nextCache[heldKey];
      continue;
    }
    const cacheKey = cacheKeys.get(key) ?? slug;
    const cached = nextCache[cacheKey];
    const source = cached?.source ?? {
      blob_sha: null,
      content_sha256: null,
      model: null,
      schema_version: ENRICHMENT_SCHEMA_VERSION,
      translation_applicable: null,
    };
    nextCache[cacheKey] = {
      content: Object.fromEntries(SUMMARY_FIELDS.map(field => [field, repo.detail[field]])),
      ...(Object.hasOwn(cached ?? {}, "summaries") ? { summaries: cached.summaries } : {}),
      ...(Object.hasOwn(cached ?? {}, "evidence") ? { evidence: cached.evidence } : {}),
      ...(Object.hasOwn(cached ?? {}, "invariants") ? { invariants: cached.invariants } : {}),
      ...(Object.hasOwn(cached ?? {}, "inference_fields") ? { inference_fields: cached.inference_fields } : {}),
      source,
    };
    cacheKeys.set(key, cacheKey);
  }

  let nextPage = replaceMarkedRegion(page, REPOS_START, REPOS_END, "REPOS", `const REPOS = ${inlineJson(repos)};`);
  // The same array is written again as crawlable markup, so a client without JavaScript
  // and a link unfurler still see the day's repositories.
  nextPage = replaceMarkedRegion(nextPage, NOSCRIPT_START, NOSCRIPT_END, "noscript list", renderNoscriptList(repos));
  nextPage = replaceMarkedRegion(nextPage, JSONLD_START, JSONLD_END, "ItemList", renderItemListJsonLd(repos));
  nextPage = replaceMarkedRegion(
    nextPage,
    DATE_START,
    DATE_END,
    "date",
    `<time id="lastUpdated" datetime="${statsDate}">${statsDate} (Asia/Seoul)</time>`,
  );
  const summaryCacheText = `${JSON.stringify(nextCache, null, 2)}\n`;
  validateSnapshotPair(nextPage, summaryCacheText, statsDate);
  return { page: nextPage, summaryCacheText };
}

async function cleanup(paths) {
  await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => {})));
}

export async function installPageSnapshot({
  pagePath,
  cachePath,
  page,
  summaryCacheText,
  renameImpl = rename,
}) {
  const originals = await Promise.all([readFile(pagePath), readFile(cachePath)]);
  if (originals[0].equals(Buffer.from(page)) && originals[1].equals(Buffer.from(summaryCacheText))) return false;

  const suffix = `${process.pid}-${randomUUID()}`;
  const pagePending = `${pagePath}.pending-${suffix}`;
  const cachePending = `${cachePath}.pending-${suffix}`;
  const pageBackup = `${pagePath}.backup-${suffix}`;
  const cacheBackup = `${cachePath}.backup-${suffix}`;
  const temporary = [pagePending, cachePending, pageBackup, cacheBackup];
  let pageBacked = false;
  let cacheBacked = false;
  let pageInstalled = false;
  let cacheInstalled = false;

  try {
    await Promise.all([
      writeFile(pagePending, page),
      writeFile(cachePending, summaryCacheText),
    ]);
    const prepared = await Promise.all([readFile(pagePending, "utf8"), readFile(cachePending, "utf8")]);
    const statsDate = parsePageRepos(prepared[0])[0]?._stats_date;
    validateSnapshotPair(prepared[0], prepared[1], statsDate);

    await renameImpl(pagePath, pageBackup);
    pageBacked = true;
    await renameImpl(cachePath, cacheBackup);
    cacheBacked = true;
    await renameImpl(pagePending, pagePath);
    pageInstalled = true;
    await renameImpl(cachePending, cachePath);
    cacheInstalled = true;
    await cleanup([pageBackup, cacheBackup]);
    return true;
  } catch (error) {
    const rollbackErrors = [];
    if (pageInstalled) await rm(pagePath, { force: true }).catch(rollbackError => rollbackErrors.push(rollbackError));
    if (cacheInstalled) await rm(cachePath, { force: true }).catch(rollbackError => rollbackErrors.push(rollbackError));
    if (pageBacked) await rename(pageBackup, pagePath).catch(rollbackError => rollbackErrors.push(rollbackError));
    if (cacheBacked) await rename(cacheBackup, cachePath).catch(rollbackError => rollbackErrors.push(rollbackError));
    await cleanup(temporary);
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Snapshot installation and rollback failed");
    throw error;
  }
}

async function fetchTrendingPage(period, { fetchImpl, sleep, maxAttempts = 3, maxRetryDelay = 300000, collectionBudget = null }) {
  const url = `https://github.com/trending?since=${period}`;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new Error("maxAttempts must be between 1 and 3");
  collectionBudget?.admitLogical();
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    collectionBudget?.admitAttempt();
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: "text/html" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (!isTimeout(error) || attempt + 1 >= maxAttempts) throw new Error(`Trending request failed for ${period}`);
      const delay = collectionBudget ? [2000, 8000][attempt] : boundedDelay([2000, 8000][attempt], maxRetryDelay);
      collectionBudget?.admitSleep(delay);
      await sleep(delay);
      continue;
    }
    if (response.ok) return response.text();
    if (!shouldRetry(response) || attempt + 1 >= maxAttempts) {
      throw new Error(`Trending request returned ${response.status} for ${period}`);
    }
    const delay = collectionBudget ? [2000, 8000][attempt] : retryDelay(response, attempt, maxRetryDelay);
    collectionBudget?.admitSleep(delay);
    await sleep(delay);
  }
  throw new Error(`Trending request failed for ${period}`);
}

function repositoryRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function assertTempOutput(target, label) {
  if (typeof target !== "string" || !target) throw new Error(`${label} path is required`);
  const resolved = path.resolve(target);
  const relative = path.relative(repositoryRoot(), resolved);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error(`${label} must be outside the tracked checkout`);
  }
  return resolved;
}

async function writeNewJson(target, value) {
  const resolved = assertTempOutput(target, "Frozen facts output");
  try {
    await readFile(resolved);
    throw new Error("Frozen facts output already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await mkdir(path.dirname(resolved), { recursive: true });
  const pending = `${resolved}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(pending, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(pending, resolved);
  } finally {
    await rm(pending, { force: true });
  }
}

async function filterCommitContinuityGaps(collected, { priorHeadsPath, fetchImpl, sleep, token, collectionBudget }) {
  if (!priorHeadsPath) return collected;
  const raw = parseJsonStrict(await readFile(priorHeadsPath), "prior heads preflight", 16 * 1024 * 1024);
  const heads = raw?.heads;
  if (!heads || Array.isArray(heads) || typeof heads !== "object") return collected;
  const commitCap = EVENT_LIMITS.maxCommitPages * 100;
  const client = createGitHubClient({ fetchImpl, sleep, token, collectionBudget });
  const candidatesToCheck = collected.filter(repo => {
    const prior = heads[repo.slug.toLowerCase()];
    return prior
      && typeof prior.branch === "string"
      && /^[a-f0-9]{40}$/.test(prior.headSha ?? "")
      && prior.branch === repo.default_branch
      && prior.headSha !== repo.default_branch_head_sha;
  });
  if (!candidatesToCheck.length) return collected;
  const skipped = new Set();
  await mapWithConcurrency(candidatesToCheck, FACT_CONCURRENCY, async repo => {
    const prior = heads[repo.slug.toLowerCase()];
    try {
      const response = await client.request(githubPath(repo.slug, `/compare/${prior.headSha}...${repo.default_branch_head_sha}`));
      if (!response?.ok) return;
      const comparison = await response.json();
      if (comparison?.status === "ahead" && Number.isSafeInteger(comparison.ahead_by) && comparison.ahead_by > commitCap) {
        skipped.add(repo.slug.toLowerCase());
        process.stderr.write(
          `::warning::Skipped trending candidate ${repo.slug}: commit continuity gap (${comparison.ahead_by} commits ahead exceeds ${commitCap}-commit scan cap)\n`,
        );
      }
    } catch {
      // Preflight is best-effort; collect-repository-events.mjs remains the fail-closed authority.
    }
  });
  if (!skipped.size) return collected;
  const admitted = collected.filter(repo => !skipped.has(repo.slug.toLowerCase()));
  if (admitted.length < 10 || admitted.length > 75) {
    throw new Error(`Trending union size ${admitted.length} is outside 10-75 after continuity preflight`);
  }
  for (const period of Object.keys(PERIODS)) {
    const rankKey = `rank_${period}`;
    const ranked = admitted.filter(repo => Number.isInteger(repo[rankKey])).sort((a, b) => a[rankKey] - b[rankKey]);
    ranked.forEach((repo, index) => {
      repo[rankKey] = index + 1;
      if (repo.provenance?.trending?.[period]) {
        repo.provenance.trending[period].rank = index + 1;
        repo.provenance.trending[period].fact_sha256 = canonicalHash({
          rank: index + 1,
          gain: repo.provenance.trending[period].gain,
          language_color: repo.provenance.trending[period].language_color,
        });
      }
    });
  }
  admitted.forEach((repo, index) => { repo.display_rank = index + 1; });
  return admitted;
}

export async function collectFrozenFacts({
  factsOut,
  budgetStatePath,
  priorHeadsPath = null,
  context,
  inputSourceSha,
  hydrationSourceSha,
  productionManifestStatus,
  productionManifestSha256,
  eventOriginEpochMs,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  token = "",
  now = Date.now,
} = {}) {
  validateRunContext(context);
  if (!/^[a-f0-9]{40}$/.test(inputSourceSha ?? "")) throw new Error("Frozen facts source SHA is invalid");
  if (!/^[a-f0-9]{40}$/.test(hydrationSourceSha ?? "")) throw new Error("Frozen facts hydration source SHA is invalid");
  if (!["verified_v0", "verified_v1", "verified_404"].includes(productionManifestStatus)) {
    throw new Error("Frozen production manifest evidence is invalid");
  }
  validateProductionManifestLineage(context, productionManifestStatus, productionManifestSha256);
  if (context.parentSnapshotId !== null && context.parentSourceSha !== hydrationSourceSha) {
    throw new Error("Frozen facts hydration source does not match run lineage");
  }
  const outputPath = assertTempOutput(factsOut, "Frozen facts output");
  const statePath = assertTempOutput(budgetStatePath, "Event budget state");
  if (outputPath === statePath) throw new Error("Frozen facts and event budget paths must not alias");
  const collectionContext = createPersistentEventCollectionContext({
    statePath,
    originEpochMs: eventOriginEpochMs,
    now,
    create: true,
  });
  const periodKeys = Object.keys(PERIODS);
  const fetchedPages = await Promise.all(periodKeys.map(period => fetchTrendingPage(period, {
    fetchImpl,
    sleep,
    collectionBudget: collectionContext.budget,
  })));
  const sourceBodies = {};
  const periods = {};
  for (const [index, period] of periodKeys.entries()) {
    sourceBodies[period] = fetchedPages[index];
    periods[period] = parseTrendingHtml(fetchedPages[index], period);
  }
  const discovered = mergeTrendingPeriods(periods);
  const rawCollected = await enrichTrendingRepositories(discovered, {
    fetchImpl,
    sleep,
    token,
    collectionBudget: collectionContext.budget,
    includeLatestRelease: false,
    includeReadmeBody: true,
    concurrency: FACT_CONCURRENCY,
  });
  const collected = await filterCommitContinuityGaps(rawCollected, {
    priorHeadsPath,
    fetchImpl,
    sleep,
    token,
    collectionBudget: collectionContext.budget,
  });
  const readmes = {};
  const repositories = collected.map(value => {
    const { readme_markdown: markdown, ...repository } = value;
    readmes[repository.slug.toLowerCase()] = {
      path: repository.readme_path,
      blobSha: repository.readme_blob_sha,
      contentSha256: repository.readme_content_sha256,
      markdown: markdown ?? null,
    };
    return repository;
  });
  const payload = buildFrozenFactsEnvelope({
    context,
    inputSourceSha,
    hydrationSourceSha,
    productionManifestStatus,
    productionManifestSha256,
    repositories,
    readmes,
    trendingSourceSha256: Object.fromEntries(Object.entries(sourceBodies)
      .map(([period, html]) => [period, sha256(Buffer.from(html, "utf8"))])),
    budgetReceipt: collectionContext.budget.receipt(),
  });
  await writeNewJson(outputPath, payload);
  return payload;
}

function validateFrozenRenderEvents(facts, events) {
  const bindingKeys = new Set(["version", "snapshotId", "activeSetSha256", "factsSha256", "sourceSetSha256", "runContextSha256", "completeSetSha256"]);
  const contentKeys = ["heads", "releases", "latestReleaseIds", "commits", "estimates", "budgetReceipt"];
  if (!events || Array.isArray(events) || typeof events !== "object" || events.version !== 1
      || events.snapshotId !== facts.snapshotId || events.activeSetSha256 !== facts.activeSetSha256
      || events.factsSha256 !== facts.factsSha256
      || events.sourceSetSha256 !== facts.sourceSetSha256 || events.runContextSha256 !== facts.runContextSha256
      || !/^[a-f0-9]{64}$/.test(events.completeSetSha256 ?? "")
      || contentKeys.some(key => !Object.hasOwn(events, key))
      || Object.keys(events).some(key => !bindingKeys.has(key) && !contentKeys.includes(key))) {
    throw new Error("Frozen render event binding is invalid");
  }
  const content = Object.fromEntries(Object.entries(events).filter(([key]) => !bindingKeys.has(key)));
  if (hashCanonicalJson(content) !== events.completeSetSha256) throw new Error("Frozen render event hash is invalid");
  return events;
}

const HELD_REASONS = Object.freeze(["quality_defects", "budget_exhausted", "deadline_exhausted", "request_failed"]);

function validateFrozenEnrichmentIndex(facts, events, index) {
  const expectedKeys = ["version", "snapshotId", "activeSetSha256", "factsSha256", "sourceSetSha256", "runContextSha256", "eventsSha256", "heldRatio", "repositories"];
  if (!index || Array.isArray(index) || typeof index !== "object"
      || Object.keys(index).sort().join("\0") !== expectedKeys.sort().join("\0") || index.version !== 2
      || typeof index.heldRatio !== "number" || !(index.heldRatio >= 0 && index.heldRatio <= 0.5)
      || index.snapshotId !== facts.snapshotId || index.activeSetSha256 !== facts.activeSetSha256
      || index.factsSha256 !== facts.factsSha256
      || index.sourceSetSha256 !== facts.sourceSetSha256 || index.runContextSha256 !== facts.runContextSha256
      || index.eventsSha256 !== events.completeSetSha256
      || !index.repositories || Array.isArray(index.repositories) || typeof index.repositories !== "object") {
    throw new Error("Frozen render enrichment binding is invalid");
  }
  const slugs = facts.repositories.map(repository => repository.slug.toLowerCase());
  if (Object.keys(index.repositories).length !== slugs.length || slugs.some(slug => !Object.hasOwn(index.repositories, slug))) {
    throw new Error("Frozen render enrichment active set is incomplete");
  }
  let heldCount = 0;
  for (const [position, slug] of slugs.entries()) {
    const entry = index.repositories[slug];
    if (entry && !Array.isArray(entry) && typeof entry === "object" && entry.status === "held") {
      if (!exactObjectKeys(entry, ["status", "held_reason", "defect_codes", "warnings"])
          || !HELD_REASONS.includes(entry.held_reason) || !Array.isArray(entry.defect_codes) || !Array.isArray(entry.warnings)) {
        throw new Error("Frozen render held summary is invalid");
      }
      heldCount += 1;
      continue;
    }
    if (!entry || Array.isArray(entry) || typeof entry !== "object"
        || !exactObjectKeys(entry, ["status", "summary", "summaries", "evidence", "invariants", "inference_fields", "warnings"])
        || !["verified", "retained"].includes(entry.status) || !Array.isArray(entry.warnings)
        || !reusableSummaryEntry({ ...entry.summary, summaries: entry.summaries }, facts.repositories[position])
        || !entry.evidence || Array.isArray(entry.evidence) || typeof entry.evidence !== "object"
        || !Array.isArray(entry.invariants) || !Array.isArray(entry.inference_fields)) {
      throw new Error("Frozen render detailed summary is invalid");
    }
  }
  // The declared ratio is only trusted when it equals the ratio of the entries themselves.
  const actualHeldRatio = slugs.length === 0 ? 0 : heldCount / slugs.length;
  if (actualHeldRatio !== index.heldRatio) throw new Error("Frozen render enrichment held ratio is inconsistent with its entries");
  return index;
}

function latestReleaseDates(facts, events) {
  const releases = new Map();
  for (const release of events.releases) {
    const slug = normalizeSlug(release?.slug ?? "").toLowerCase();
    if (!Number.isSafeInteger(release.release_id) || release.release_id < 1
        || (release.published_at !== null && (typeof release.published_at !== "string" || Number.isNaN(new Date(release.published_at).getTime())))) {
      throw new Error("Frozen render release identity is invalid");
    }
    const key = `${slug}\0${release.release_id}`;
    if (releases.has(key)) throw new Error("Frozen render release identity is duplicated");
    releases.set(key, release);
  }
  const result = new Map();
  const expected = facts.repositories.map(repository => repository.slug.toLowerCase());
  if (!events.latestReleaseIds || Array.isArray(events.latestReleaseIds) || typeof events.latestReleaseIds !== "object"
      || Object.keys(events.latestReleaseIds).length !== expected.length || expected.some(slug => !Object.hasOwn(events.latestReleaseIds, slug))) {
    throw new Error("Frozen render latest release set is incomplete");
  }
  for (const slug of expected) {
    const id = events.latestReleaseIds[slug];
    if (id === null) result.set(slug, null);
    else {
      const release = releases.get(`${slug}\0${id}`);
      if (!release) throw new Error("Frozen render latest release is absent from inventory");
      result.set(slug, release.published_at?.slice(0, 10) ?? null);
    }
  }
  return result;
}

export async function renderFrozenCandidate({
  factsPath,
  eventsPath,
  enrichmentIndexPath,
  pageTemplatePath,
  pageOut,
  cacheOut,
  snapshotOut,
} = {}) {
  const outputs = [
    assertTempOutput(pageOut, "Rendered page output"),
    assertTempOutput(cacheOut, "Rendered cache output"),
    assertTempOutput(snapshotOut, "Recorder snapshot output"),
  ];
  if (new Set(outputs).size !== outputs.length) throw new Error("Frozen render outputs must not alias");
  if (outputs.some(target => target === path.resolve(factsPath ?? "") || target === path.resolve(eventsPath ?? "") || target === path.resolve(enrichmentIndexPath ?? "") || target === path.resolve(pageTemplatePath ?? ""))) {
    throw new Error("Frozen render input and output paths must not alias");
  }
  const [factsBytes, eventsBytes, indexBytes, template] = await Promise.all([
    readFile(factsPath), readFile(eventsPath), readFile(enrichmentIndexPath), readFile(pageTemplatePath, "utf8"),
  ]);
  const facts = parseFrozenFactsBytes(factsBytes);
  const events = validateFrozenRenderEvents(facts, parseJsonStrict(eventsBytes, "frozen events", 64 * 1024 * 1024));
  const index = validateFrozenEnrichmentIndex(facts, events, parseJsonStrict(indexBytes, "enrichment index", 64 * 1024 * 1024));
  const context = validateRunContext({
    observedAtUtc: facts.observedAtUtc,
    observedAtKst: facts.observedAtKst,
    statsDateKst: facts.statsDate,
    snapshotId: facts.snapshotId,
    parentSnapshotId: facts.parentSnapshotId,
    parentSourceSha: facts.parentSnapshotId === null ? null : facts.hydrationSourceSha,
  });
  if (canonicalHash(context) !== facts.runContextSha256) throw new Error("Frozen render run context is mismatched");
  const statuses = new Map(facts.repositories.map(repository => {
    const entry = index.repositories[repository.slug.toLowerCase()];
    return [repository.slug.toLowerCase(), entry.status === "held" ? { status: "held", held_reason: entry.held_reason } : { status: entry.status }];
  }));
  const summaryCache = Object.fromEntries(facts.repositories
    .filter(repository => statuses.get(repository.slug.toLowerCase()).status !== "held")
    .map(repository => [
      repository.slug,
      {
        ...index.repositories[repository.slug.toLowerCase()].summary,
        summaries: index.repositories[repository.slug.toLowerCase()].summaries,
        evidence: index.repositories[repository.slug.toLowerCase()].evidence,
        invariants: index.repositories[repository.slug.toLowerCase()].invariants,
        inference_fields: index.repositories[repository.slug.toLowerCase()].inference_fields,
      },
    ]));
  const latestReleases = latestReleaseDates(facts, events);
  const published = renderRepositoryFacts(facts.repositories, summaryCache, context, latestReleases, statuses);
  const pageSnapshot = createPageSnapshot({
    page: template,
    summaryCache,
    repos: published,
    statsDate: facts.statsDate,
  });
  const enrichmentIndexSha256 = hashCanonicalJson(index);
  const runKind = facts.parentSnapshotId === null ? "migration_baseline" : "refresh";
  const recorderSnapshot = {
    snapshotId: facts.snapshotId,
    observedAtUtc: facts.observedAtUtc,
    observedAtKst: facts.observedAtKst,
    statsDate: facts.statsDate,
    runKind,
    parentSnapshotId: facts.parentSnapshotId,
    inputSourceSha: facts.inputSourceSha,
    hydrationSourceSha: facts.hydrationSourceSha,
    sourceSetSha256: facts.sourceSetSha256,
    runContextSha256: facts.runContextSha256,
    inputManifestSha256: facts.productionManifestSha256,
    productionManifestStatus: facts.productionManifestStatus,
    activeSetSha256: facts.activeSetSha256,
    factsSha256: facts.factsSha256,
    eventsSha256: events.completeSetSha256,
    enrichmentIndexSha256,
    ...(facts.productionManifestStatus === "verified_404" ? {
      explicitBootstrapSourceSha: facts.hydrationSourceSha,
    } : {}),
    repositories: facts.repositories,
  };
  await Promise.all([mkdir(path.dirname(outputs[0]), { recursive: true }), mkdir(path.dirname(outputs[1]), { recursive: true })]);
  await Promise.all([writeFile(outputs[0], template, { flag: "wx" }), writeFile(outputs[1], "{}\n", { flag: "wx" })]);
  await installPageSnapshot({ pagePath: outputs[0], cachePath: outputs[1], ...pageSnapshot });
  await writeNewJson(outputs[2], recorderSnapshot);
  return { repositories: published.length, snapshotId: facts.snapshotId, recorderSnapshot };
}

export async function runTrendingUpdate({
  check = false,
  pagePath,
  cachePath,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  token = "",
  context,
} = {}) {
  if (!pagePath || !cachePath) throw new Error("pagePath and cachePath are required");
  validateRunContext(context);
  const [page, cacheText] = await Promise.all([readFile(pagePath, "utf8"), readFile(cachePath, "utf8")]);
  const summaryCache = JSON.parse(cacheText);
  const periods = Object.fromEntries(await Promise.all(Object.keys(PERIODS).map(async period => [
    period,
    parseTrendingHtml(await fetchTrendingPage(period, { fetchImpl, sleep }), period),
  ])));
  const discovered = mergeTrendingPeriods(periods);
  const statsDate = context.statsDateKst;
  const repos = await enrichTrendingRepositories(discovered, {
    fetchImpl,
    sleep,
    token,
  });
  const requestCount = repos.requestCount;
  const publishedRepos = renderRepositoryFacts(repos, summaryCache, context, repos.latestReleases);
  const snapshot = createPageSnapshot({ page, summaryCache, repos: publishedRepos, statsDate });
  const changed = page !== snapshot.page || cacheText !== snapshot.summaryCacheText;
  if (!check && changed) await installPageSnapshot({ pagePath, cachePath, ...snapshot });
  return { changed, repos, requestCount, statsDate, snapshotId: context.snapshotId };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.includes("--render-facts")) {
    const allowed = new Set(["--render-facts", "--events", "--enrichment-index", "--page-template", "--page-out", "--cache-out", "--snapshot-out"]);
    const values = {};
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index];
      const value = args[index + 1];
      if (!allowed.has(key) || !value || Object.hasOwn(values, key)) throw new Error("Invalid frozen render CLI arguments");
      values[key] = value;
    }
    if (Object.keys(values).length !== allowed.size) throw new Error("Invalid frozen render CLI arguments");
    const result = await renderFrozenCandidate({
      factsPath: values["--render-facts"],
      eventsPath: values["--events"],
      enrichmentIndexPath: values["--enrichment-index"],
      pageTemplatePath: values["--page-template"],
      pageOut: values["--page-out"],
      cacheOut: values["--cache-out"],
      snapshotOut: values["--snapshot-out"],
    });
    console.log(JSON.stringify({ snapshotId: result.snapshotId, repositories: result.repositories }));
  } else if (args.includes("--facts-out")) {
    const values = {};
    for (let index = 0; index < args.length; index += 2) {
      const key = args[index];
      const value = args[index + 1];
      if (!["--facts-out", "--budget-state", "--prior-heads"].includes(key) || !value || Object.hasOwn(values, key)) {
        throw new Error("Usage: node scripts/update-trending.mjs --facts-out FILE --budget-state FILE [--prior-heads FILE]");
      }
      values[key] = value;
    }
    if (!values["--facts-out"] || !values["--budget-state"]) {
      throw new Error("Usage: node scripts/update-trending.mjs --facts-out FILE --budget-state FILE [--prior-heads FILE]");
    }
    const originText = process.env.EVENT_ORIGIN_EPOCH_MS ?? "";
    if (!/^[1-9]\d*$/.test(originText) || !Number.isSafeInteger(Number(originText))) throw new Error("Event origin is invalid");
    const numericOverrides = Object.keys(process.env).filter(name => /^EVENT_.*(?:CAP|LIMIT|TIMEOUT|DEADLINE|ATTEMPTS|RETRIES)$/i.test(name));
    if (numericOverrides.length) throw new Error("Event numeric overrides are forbidden");
    const result = await collectFrozenFacts({
      factsOut: values["--facts-out"],
      budgetStatePath: values["--budget-state"],
      priorHeadsPath: values["--prior-heads"] ?? null,
      context: readRunContext(process.env),
      inputSourceSha: process.env.INPUT_SOURCE_SHA ?? "",
      hydrationSourceSha: process.env.HYDRATION_SOURCE_SHA ?? "",
      productionManifestStatus: process.env.PRODUCTION_MANIFEST_STATUS ?? "",
      productionManifestSha256: process.env.PRODUCTION_MANIFEST_STATUS === "verified_404"
        ? null
        : process.env.PRODUCTION_MANIFEST_SHA256 ?? "",
      eventOriginEpochMs: Number(originText),
      token: process.env.GITHUB_TOKEN ?? "",
    });
    console.log(JSON.stringify({ version: result.version, snapshotId: result.snapshotId, repositories: result.repositories.length, factsSha256: result.factsSha256 }));
  } else {
    if (args.some(arg => arg !== "--check") || args.filter(arg => arg === "--check").length > 1) {
      throw new Error("Usage: node scripts/update-trending.mjs [--check]");
    }
    const check = args.includes("--check");
    const result = await runTrendingUpdate({
      check,
      pagePath: fileURLToPath(new URL("../index.html", import.meta.url)),
      cachePath: fileURLToPath(new URL("../data/repo-summaries.json", import.meta.url)),
      token: process.env.GITHUB_TOKEN ?? "",
      context: readRunContext(process.env),
    });
    console.log(`${check ? "Validated" : result.changed ? "Updated" : "Unchanged"}: ${result.repos.length} repositories for ${result.statsDate} (Asia/Seoul)`);
  }

}
