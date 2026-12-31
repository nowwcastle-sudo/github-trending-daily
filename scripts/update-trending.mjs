import { createHash } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseJsonStrict, validateCatalogDocument } from "./build-pages-artifact.mjs";
import {
  FIELD_TAG_IDS,
  FORM_TAG_IDS,
  TAG_RULE_VERSION,
  isDocsOrListRepository,
} from "./classification-judgments.mjs";
import { atomicWriteFiles, slugToFile } from "./lib/fs-utils.mjs";
import {
  SUMMARY_FIELDS,
  SUMMARY_LOCALES,
  enrichRepositorySummary,
  extractInstallCommand,
  extractInstallCommandFromUsage,
  validLocaleSummaries,
} from "./llm-enrichment.mjs";

export { extractInstallCommand, extractInstallCommandFromUsage };
import { detectReadmeVariantPaths, inferReadmeLocale } from "./readme-variants.mjs";
import { readRunContext, validateRunContext } from "./run-context.mjs";
import { classifyRepository as classifyRepositoryWithJev, unavailableClassification } from "./typesafe-client.mjs";
import { buildLatestFromCatalog } from "./update-latest-feed.mjs";

const PERIODS = {
  daily: { field: "stars_daily", label: "today" },
  weekly: { field: "stars_weekly", label: "this week" },
  monthly: { field: "stars_monthly", label: "this month" },
};

const MAX_README_API_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_README_BYTES = 200 * 1024;
const MAX_QUARANTINE_RATIO = 0.1;
const MAX_MEMBERSHIP_SNAPSHOTS = 60;
const MAX_MEMBERSHIP_EVENTS = 100;
export const MAX_MEMBERSHIP_EXITED = 50;
export const MAX_EVER_SEEN_SLUGS = 1000;
export const MAX_ENRICHMENT_CACHE_ENTRIES = 250;
export const ENRICHMENT_CACHE_TTL_DAYS = 30;
const GITHUB_REQUESTS_PER_REPOSITORY = 11;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_REQUESTS = 75 * GITHUB_REQUESTS_PER_REPOSITORY * DEFAULT_MAX_ATTEMPTS;
const FACT_CONCURRENCY = 6;
const ENRICHMENT_CONCURRENCY = 4;

const DATE_START = "<!-- GENERATED:TRENDING-DATE:START -->";
const DATE_END = "<!-- GENERATED:TRENDING-DATE:END -->";
const NOSCRIPT_START = "<!-- GENERATED:TRENDING-NOSCRIPT:START -->";
const NOSCRIPT_END = "<!-- GENERATED:TRENDING-NOSCRIPT:END -->";
const JSONLD_START = "<!-- GENERATED:TRENDING-JSONLD:START -->";
const JSONLD_END = "<!-- GENERATED:TRENDING-JSONLD:END -->";
const NOSCRIPT_DESC_LIMIT = 160;

class RequestLimitError extends Error {}
class RetryDelayError extends Error {}
export class SystemicError extends Error {}

const defaultSleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function periodConfig(period) {
  const config = PERIODS[period];
  if (!config) throw new Error(`Unsupported Trending period: ${period}`);
  return config;
}

function normalizeSlug(rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new Error(`Invalid repository path: ${rawPath}`);
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(decoded)) {
    throw new Error(`Invalid repository path: ${rawPath}`);
  }
  return decoded;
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

function assertSystemicResponse(response) {
  if (response?.status === 401) {
    throw new SystemicError("GitHub API rejected credentials (401)");
  }
  if (response?.status === 403 && response.headers?.get("x-ratelimit-remaining") === "0") {
    throw new SystemicError("GitHub API primary rate limit exhausted (403)");
  }
}

export function parseTrendingHtml(html, period) {
  const { field, label } = periodConfig(period);
  if (typeof html !== "string" || !html.trim()) throw new Error("Trending HTML is empty");

  const repos = [];
  const seen = new Set();
  const bad = [];
  const articles = html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/gi);
  for (const [, attributes, body] of articles) {
    if (!/\bclass\s*=\s*(?:"[^"]*\bBox-row\b[^"]*"|'[^']*\bBox-row\b[^']*')/i.test(attributes)) continue;
    try {
      const heading = body.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? "";
      const repoPath = heading.match(/<a\b[^>]*\bhref\s*=\s*(?:"\/([^"?#]+)"|'\/([^'?#]+)')/i);
      if (!repoPath) throw new Error("Invalid Trending repository link");
      const slug = normalizeSlug(repoPath[1] ?? repoPath[2]);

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
    } catch (error) {
      bad.push(error);
    }
  }
  if (bad.length > (repos.length + bad.length) * MAX_QUARANTINE_RATIO) throw bad[0];
  for (const error of bad) process.stderr.write(`::warning::Skipped a ${period} Trending row: ${error.message}\n`);

  if (!repos.length) throw new Error("Trending page contains no Trending repositories");
  if (repos.length < 5) {
    throw new Error(`Trending ${period} expected at least 5 repositories, got ${repos.length}${bad.length ? `: ${bad[0].message}` : ""}`);
  }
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
      } else {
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

  if (merged.length < 10 || merged.length > 75) {
    throw new Error(`Trending union size ${merged.length} is outside 10-75`);
  }
  return merged;
}

function createGitHubClient({
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  token = "",
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxRetryDelay = 300000,
} = {}) {
  if (typeof fetchImpl !== "function" || typeof sleep !== "function") throw new Error("fetchImpl and sleep must be functions");
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("maxRequests must be a positive integer");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new Error("maxAttempts must be between 1 and 3");
  if (!Number.isSafeInteger(maxRetryDelay) || maxRetryDelay < 0) throw new Error("maxRetryDelay must be a non-negative integer");

  let requestCount = 0;
  return {
    get requestCount() { return requestCount; },
    async request(apiPath) {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (requestCount >= maxRequests) throw new RequestLimitError(`GitHub request limit ${maxRequests} exceeded`);
        requestCount += 1;
        let response;
        try {
          response = await fetchImpl(`https://api.github.com${apiPath}`, {
            headers: {
              Accept: "application/vnd.github+json",
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              "X-GitHub-Api-Version": "2022-11-28",
            },
            signal: AbortSignal.timeout(30_000),
          });
        } catch (error) {
          if (!isTimeout(error)) throw new Error(`GitHub request failed for ${apiPath}`);
          if (attempt + 1 >= maxAttempts) throw new Error(`GitHub request timed out for ${apiPath}`);
          await sleep(boundedDelay([2000, 8000][attempt], maxRetryDelay));
          continue;
        }
        if (!shouldRetry(response) || attempt + 1 >= maxAttempts) {
          assertSystemicResponse(response);
          return response;
        }
        await sleep(retryDelay(response, attempt, maxRetryDelay));
      }
      throw new Error(`GitHub request failed for ${apiPath}`);
    },
  };
}

async function requireGitHubJson(response, apiPath) {
  if (!response?.ok) throw new Error(`GitHub request returned ${response?.status} for ${apiPath}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`Invalid GitHub JSON for ${apiPath}`);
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

async function classifyRepositoryFacts({ slug, description, primary_language, topics, readme }, options) {
  const outcome = await classifyRepositoryWithJev({ slug, description, primary_language, topics, readme }, {
    typeSafeClient: options?.typeSafeClient,
    threshold: options?.classificationThreshold,
  });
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
    if (value.content !== "" || !Number.isSafeInteger(value.size) || value.size < 0 || value.size > MAX_README_API_BYTES) {
      throw new Error(`Invalid canonical README metadata for ${normalizedSlug}`);
    }
    contentsBytes = null;
  } else {
    try {
      contentsBytes = decodeBoundedBase64(value.content, MAX_README_API_BYTES);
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
    bytes = decodeBoundedBase64(blob.content, MAX_README_API_BYTES);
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

async function fetchReadmeDirectoryTree(client, normalizedSlug, headSha, canonicalPath) {
  const directory = canonicalPath.includes("/") ? canonicalPath.slice(0, canonicalPath.lastIndexOf("/")) : "";
  let treePath = githubPath(normalizedSlug, `/git/trees/${headSha}`);
  let tree = await requireGitHubJson(await client.request(treePath), treePath);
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
  return {
    truncated: tree.truncated,
    tree: tree.tree.map(item => (item && typeof item.path === "string" && directory ? { ...item, path: `${directory}/${item.path}` } : item)),
  };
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
    try { bytes = decodeBoundedBase64(blob.content, MAX_README_API_BYTES); }
    catch { throw new Error(`README variant blob identity is invalid for ${normalizedSlug}`); }
    const markdown = decodeUtf8Strict(bytes);
    const entry = {
      locale: variant.locale,
      path: variant.path,
      blob_sha: variant.blobSha,
      content_sha256: sha256(bytes),
    };
    if (options.includeVariantBody === true) {
      entry.markdown = bytes.length <= MAX_CACHED_README_BYTES ? markdown : null;
    }
    variants.push(entry);
  }
  return variants;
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
    topics: [...metadata.topics].sort(),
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
    repository: { api_path: repositoryPath, fact_sha256: canonicalHash(repositorySourceFacts) },
    contributors: { api_path: contributorsPath, fact_sha256: canonicalHash({ contributors }) },
    default_branch_head: { api_path: headPath, fact_sha256: canonicalHash({ sha: head.sha }) },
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
  includeLatestRelease = true,
  includeReadmeBody = false,
  includeVariantBody = false,
  concurrency = FACT_CONCURRENCY,
} = {}) {
  if (!Array.isArray(discovered) || discovered.length < 10 || discovered.length > 75) {
    throw new Error("Discovered repositories must contain 10-75 entries");
  }
  const client = createGitHubClient({ fetchImpl, sleep, token, maxRequests, maxAttempts, maxRetryDelay });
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
  const quarantined = [];
  const collected = await mapWithConcurrency(normalized, concurrency, async ({ discoveredRepo, slug, key, index }) => {
    try {
      const facts = await fetchRepositoryFacts(slug, {
        client,
        source: discoveredRepo,
        displayRank: index + 1,
        includeReadmeBody,
        includeVariantBody,
      });
      if (includeLatestRelease) latestReleases.set(key, await fetchLatestRelease(slug, { client }));
      return facts;
    } catch (error) {
      if (error instanceof RequestLimitError || error instanceof RetryDelayError || error instanceof SystemicError) throw error;
      quarantined.push({ slug, action: "quarantined", reason: `GitHub metadata unavailable for ${slug}: ${error.message}` });
      return null;
    }
  });
  if (quarantined.length > normalized.length * MAX_QUARANTINE_RATIO) {
    throw new Error(quarantined[0].reason);
  }
  const repos = collected.filter(Boolean);
  Object.defineProperty(repos, "quarantined", { value: quarantined, enumerable: false });
  Object.defineProperty(repos, "requestCount", { value: client.requestCount, enumerable: false });
  Object.defineProperty(repos, "latestReleases", { value: latestReleases, enumerable: false });
  return repos;
}

export function updateMembershipHistory(existingHistory, facts, context) {
  const history = existingHistory && typeof existingHistory === "object"
    ? existingHistory
    : { version: 1, baselineAt: context.observedAtUtc, snapshots: [], exited: [], events: [], everSeenSlugs: [] };
  const priorSnapshots = Array.isArray(history.snapshots) ? history.snapshots : [];
  const previousSnapshot = priorSnapshots.at(-1) ?? null;
  const previousSlugs = new Set((previousSnapshot?.slugs ?? []).map(slug => slug.toLowerCase()));
  const everSeenSlugs = new Set(
    (Array.isArray(history.everSeenSlugs) ? history.everSeenSlugs : []).map(slug => String(slug).toLowerCase()),
  );
  for (const snap of priorSnapshots) {
    for (const slug of snap.slugs ?? []) {
      everSeenSlugs.add(slug.toLowerCase());
    }
  }

  const currentSlugs = new Set(facts.map(fact => fact.slug.toLowerCase()));
  const statusBySlug = new Map();
  const newEvents = [];
  for (const [ordinal, fact] of facts.entries()) {
    const key = fact.slug.toLowerCase();
    let status;
    if (!previousSnapshot) {
      status = "baseline_present";
    } else if (previousSlugs.has(key)) {
      status = "stayed";
    } else if (everSeenSlugs.has(key)) {
      status = "reentered";
    } else {
      status = "new";
    }
    statusBySlug.set(key, status);
    everSeenSlugs.add(key);
    if (status === "new" || status === "reentered") {
      newEvents.push({
        snapshotId: context.snapshotId,
        generatedAt: context.observedAtUtc,
        statsDate: context.statsDateKst,
        ordinal,
        slug: key,
        displaySlug: fact.slug,
        status,
      });
    }
  }

  const priorExitedBySlug = new Map(
    (Array.isArray(history.exited) ? history.exited : [])
      .filter(row => row?.slug && !currentSlugs.has(row.slug.toLowerCase()))
      .map(row => [row.slug.toLowerCase(), row]),
  );
  if (previousSnapshot) {
    for (const slug of previousSnapshot.slugs ?? []) {
      const key = slug.toLowerCase();
      if (!currentSlugs.has(key)) {
        priorExitedBySlug.set(key, {
          slug,
          lastSeenAt: previousSnapshot.generatedAt,
          exitedAt: context.observedAtUtc,
        });
      }
    }
  }

  const nextSnapshots = [
    ...priorSnapshots,
    {
      snapshotId: context.snapshotId,
      generatedAt: context.observedAtUtc,
      statsDate: context.statsDateKst,
      slugs: facts.map(fact => fact.slug),
    },
  ].slice(-MAX_MEMBERSHIP_SNAPSHOTS);

  const nextEvents = [
    ...(Array.isArray(history.events) ? history.events : []),
    ...newEvents,
  ].slice(-MAX_MEMBERSHIP_EVENTS);

  const boundedExited = [...priorExitedBySlug.values()]
    .sort((left, right) => {
      const timeCmp = String(right?.exitedAt ?? "").localeCompare(String(left?.exitedAt ?? ""));
      return timeCmp !== 0 ? timeCmp : String(left?.slug ?? "").localeCompare(String(right?.slug ?? ""));
    })
    .slice(0, MAX_MEMBERSHIP_EXITED);

  const retainedEverSeen = new Set();
  for (let index = nextSnapshots.length - 1; index >= 0; index -= 1) {
    for (const slug of nextSnapshots[index]?.slugs ?? []) {
      retainedEverSeen.add(String(slug).toLowerCase());
    }
  }
  for (let index = nextEvents.length - 1; index >= 0; index -= 1) {
    if (nextEvents[index]?.slug) {
      retainedEverSeen.add(String(nextEvents[index].slug).toLowerCase());
    }
  }
  for (const row of boundedExited) {
    if (row?.slug) retainedEverSeen.add(String(row.slug).toLowerCase());
  }
  for (const slug of everSeenSlugs) {
    if (retainedEverSeen.size >= MAX_EVER_SEEN_SLUGS) break;
    retainedEverSeen.add(slug);
  }

  const nextHistory = {
    version: 1,
    baselineAt: history.baselineAt || context.observedAtUtc,
    snapshots: nextSnapshots,
    exited: boundedExited,
    events: nextEvents,
    everSeenSlugs: [...retainedEverSeen].slice(0, MAX_EVER_SEEN_SLUGS).sort(),
  };
  return { history: nextHistory, statusBySlug };
}

export function pruneEnrichmentCache(cache, activeKeys, observedAtUtc) {
  const activeSet = activeKeys instanceof Set
    ? new Set([...activeKeys].map(key => String(key).toLowerCase()))
    : new Set([...(activeKeys ?? [])].map(key => String(key).toLowerCase()));
  const observedMs = Date.parse(String(observedAtUtc ?? ""));
  const ttlMs = ENRICHMENT_CACHE_TTL_DAYS * 86_400_000;
  const pruned = {};
  const nonActive = [];

  for (const [rawKey, entry] of Object.entries(cache ?? {})) {
    const key = String(rawKey).toLowerCase();
    if (activeSet.has(key)) {
      pruned[key] = entry;
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!validLocaleSummaries(entry.summaries)) continue;
    const generatedMs = Date.parse(String(entry.generated_at ?? ""));
    if (!Number.isFinite(generatedMs)) continue;
    if (Number.isFinite(observedMs) && (observedMs - generatedMs) > ttlMs) continue;
    nonActive.push({ key, entry, generatedMs });
  }

  const remainingCapacity = Math.max(0, MAX_ENRICHMENT_CACHE_ENTRIES - Object.keys(pruned).length);
  nonActive.sort((left, right) => {
    const timeCmp = right.generatedMs - left.generatedMs;
    return timeCmp !== 0 ? timeCmp : left.key.localeCompare(right.key);
  });
  for (const item of nonActive.slice(0, remainingCapacity)) {
    pruned[item.key] = item.entry;
  }
  return pruned;
}

async function pruneOrphanReadmes(rootDir, facts) {
  const readmesDir = path.join(rootDir, "data", "readmes");
  const activeFiles = new Set(facts.map(fact => slugToFile(fact.slug)));
  let entries;
  try {
    entries = await readdir(readmesDir);
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const name of entries) {
    if (name.endsWith(".json") && !activeFiles.has(name)) {
      await rm(path.join(readmesDir, name), { force: true });
      removed += 1;
    }
  }
  return removed;
}

export function buildReadmeCacheEntry(fact) {
  const canonicalMarkdown = typeof fact.readme_markdown === "string"
    && Buffer.byteLength(fact.readme_markdown, "utf8") <= MAX_CACHED_README_BYTES
    ? fact.readme_markdown
    : null;
  return {
    slug: fact.slug,
    defaultBranchHeadSha: fact.default_branch_head_sha,
    canonical: {
      locale: fact.readme_locale ?? null,
      path: fact.readme_path ?? null,
      blobSha: fact.readme_blob_sha ?? null,
      contentSha256: fact.readme_content_sha256 ?? null,
      markdown: canonicalMarkdown,
    },
    variants: (fact.readme_variants ?? []).map(variant => ({
      locale: variant.locale,
      path: variant.path,
      blobSha: variant.blob_sha,
      contentSha256: variant.content_sha256,
      markdown: typeof variant.markdown === "string"
        && Buffer.byteLength(variant.markdown, "utf8") <= MAX_CACHED_README_BYTES
        ? variant.markdown
        : null,
    })),
  };
}

function parseUtcDayMs(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(value.trim());
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === match[1] ? ms : null;
}

function ageDaysFrom(dateValue, statsDate) {
  const refMs = parseUtcDayMs(statsDate);
  const dateMs = parseUtcDayMs(dateValue);
  if (refMs === null || dateMs === null) return null;
  return Math.max(0, Math.floor((refMs - dateMs) / 86_400_000));
}

function computeMembershipCounts(membershipHistory, slug) {
  const key = String(slug ?? "").toLowerCase();
  const snapshotIds = new Set();
  for (const snapshot of membershipHistory?.snapshots ?? []) {
    if (snapshot?.snapshotId && (snapshot?.slugs ?? []).some(entry => String(entry).toLowerCase() === key)) {
      snapshotIds.add(snapshot.snapshotId);
    }
  }
  let reentryCount = 0;
  for (const event of membershipHistory?.events ?? []) {
    if (String(event?.slug ?? "").toLowerCase() !== key) continue;
    if (event?.snapshotId) snapshotIds.add(event.snapshotId);
    if (event?.status === "reentered") reentryCount += 1;
  }
  return {
    snapshot_count: Math.max(1, snapshotIds.size),
    reentry_count: reentryCount,
  };
}

export function computeRepositoryHealth({
  pushed_at,
  latest_release_at,
  has_release,
  has_license,
  is_docs_list,
  install_command,
  snapshot_count,
  reentry_count,
}, statsDate) {
  const pushAge = ageDaysFrom(pushed_at, statsDate);
  const pushPoints = pushAge === null ? 0 : (pushAge <= 14 ? 35 : (pushAge <= 60 ? 20 : (pushAge <= 180 ? 10 : 0)));

  const releaseAge = has_release ? ageDaysFrom(latest_release_at, statsDate) : null;
  const releasePoints = releaseAge === null ? 0 : (releaseAge <= 90 ? 20 : 12);

  const licensePoints = has_license ? 15 : 0;

  const hasInstall = Boolean(typeof install_command === "string" && install_command.trim());
  const actionPoints = is_docs_list ? (hasInstall ? 10 : 0) : (hasInstall ? 20 : 8);

  const snapshots = Number.isInteger(snapshot_count) && snapshot_count >= 1 ? snapshot_count : 1;
  const reentries = Number.isInteger(reentry_count) && reentry_count >= 0 ? reentry_count : 0;
  const retentionPoints = (snapshots >= 3 || reentries >= 1) ? 10 : (snapshots === 2 ? 6 : 2);

  return Math.min(100, Math.max(0, pushPoints + releasePoints + licensePoints + actionPoints + retentionPoints));
}

export function computeCatalogHealthFields({
  repo,
  readmeMarkdown = null,
  membershipHistory = null,
  statsDate,
  fallbackUsage = null,
}) {
  const rawRelease = repo?.latest_release ?? repo?.latest_release_at ?? null;
  const latest_release_at = parseUtcDayMs(rawRelease) !== null ? String(rawRelease).slice(0, 10) : null;
  const has_release = latest_release_at !== null;
  const rawLicense = typeof repo?.license_spdx === "string" ? repo.license_spdx.trim() : "";
  const license_spdx = rawLicense || null;
  const has_license = Boolean(license_spdx && license_spdx !== "NOASSERTION");
  const install_command = extractInstallCommand(readmeMarkdown) ?? extractInstallCommandFromUsage(fallbackUsage) ?? null;
  const { snapshot_count, reentry_count } = computeMembershipCounts(membershipHistory, repo?.slug);
  const health_score = computeRepositoryHealth({
    pushed_at: repo?.pushed_at ?? null,
    latest_release_at,
    has_release,
    has_license,
    is_docs_list: Boolean(repo?.is_docs_list),
    install_command,
    snapshot_count,
    reentry_count,
  }, statsDate);
  return {
    latest_release_at,
    has_release,
    license_spdx,
    has_license,
    install_command,
    snapshot_count,
    reentry_count,
    health_score,
  };
}

export function buildCatalogDocument({ facts, latestReleases, statusBySlug, summaryResults, membershipHistory, context }) {
  const repos = facts.map(fact => {
    const key = fact.slug.toLowerCase();
    const summaryResult = summaryResults.get(key);
    const held = summaryResult?.status === "held";
    const pushedAt = fact.pushed_at ? fact.pushed_at.slice(0, 10) : null;
    const latestRelease = latestReleases?.get(key) ?? null;
    const isDocsList = isDocsOrListRepository({
      slug: fact.slug,
      description: fact.description ?? "",
      topics: fact.topics ?? [],
      field_tags: fact.field_tags ?? [],
      form_tags: fact.form_tags ?? [],
    });
    const health = computeCatalogHealthFields({
      repo: {
        slug: fact.slug,
        pushed_at: pushedAt,
        latest_release: latestRelease,
        license_spdx: fact.license_spdx ?? null,
        is_docs_list: isDocsList,
      },
      readmeMarkdown: fact.readme_markdown ?? "",
      membershipHistory,
      statsDate: context.statsDateKst,
      fallbackUsage: held ? null : (summaryResult?.summaries?.en?.usage ?? null),
    });
    const row = {
      slug: fact.slug,
      name: fact.display_slug,
      desc: fact.description ?? "",
      lang: fact.primary_language ?? "",
      color: fact.language_color ?? "#8b949e",
      topics: [...(fact.topics ?? [])],
      stars: fact.stars,
      forks: fact.forks,
      issues: fact.open_issues_and_pull_requests,
      contributors: fact.contributors,
      created_at: fact.created_at ?? null,
      pushed_at: pushedAt,
      latest_release: latestRelease,
      rank_daily: fact.rank_daily ?? null,
      rank_weekly: fact.rank_weekly ?? null,
      rank_monthly: fact.rank_monthly ?? null,
      stars_daily: fact.gain_daily ?? null,
      stars_weekly: fact.gain_weekly ?? null,
      stars_monthly: fact.gain_monthly ?? null,
      tag_rule_version: fact.tag_rule_version ?? TAG_RULE_VERSION,
      field_tags: [...(fact.field_tags ?? ["unclassified"])],
      form_tags: [...(fact.form_tags ?? [])],
      is_docs_list: isDocsList,
      summary_status: summaryResult?.status ?? "degraded",
      membership_status: statusBySlug.get(key) ?? "stayed",
      signal: null,
      ...health,
    };
    if (held && summaryResult.held_reason) {
      row.held_reason = summaryResult.held_reason;
    }
    return row;
  });

  const catalog = {
    version: 1,
    snapshotId: context.snapshotId,
    generatedAt: context.observedAtUtc,
    statsDate: context.statsDateKst,
    exited: membershipHistory.exited ?? [],
    repos,
  };
  return validateCatalogDocument(catalog);
}

export function buildSummaryFiles({ facts, summaryResults, context }) {
  const files = {};
  for (const locale of SUMMARY_LOCALES) {
    const summaries = {};
    for (const fact of facts) {
      const result = summaryResults.get(fact.slug.toLowerCase());
      if (!result || result.status === "held" || !result.summaries?.[locale]) continue;
      summaries[fact.slug] = Object.fromEntries(SUMMARY_FIELDS.map(field => [field, result.summaries[locale][field]]));
    }
    files[locale] = {
      version: 1,
      locale,
      generatedAt: context.observedAtUtc,
      summaries,
    };
  }
  return files;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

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

function replaceMarkedRegion(value, start, end, name, body) {
  const starts = value.split(start).length - 1;
  const ends = value.split(end).length - 1;
  if (starts !== 1 || ends !== 1) throw new Error(`Expected exactly one ${name} marker pair`);
  const from = value.indexOf(start);
  const to = value.indexOf(end, from + start.length);
  if (to < from) throw new Error(`Invalid ${name} marker order`);
  return `${value.slice(0, from + start.length)}\n${body}\n${value.slice(to)}`;
}

export function updateIndexHtmlMarkers(page, { repos, statsDate }) {
  let nextPage = replaceMarkedRegion(page, NOSCRIPT_START, NOSCRIPT_END, "noscript list", renderNoscriptList(repos));
  nextPage = replaceMarkedRegion(nextPage, JSONLD_START, JSONLD_END, "ItemList", renderItemListJsonLd(repos));
  nextPage = replaceMarkedRegion(
    nextPage,
    DATE_START,
    DATE_END,
    "date",
    `<time id="lastUpdated" datetime="${statsDate}">${statsDate} (Asia/Seoul)</time>`,
  );
  return nextPage;
}

async function fetchTrendingPage(period, { fetchImpl, sleep, maxAttempts = 3, maxRetryDelay = 300000 }) {
  const url = `https://github.com/trending?since=${period}`;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: "text/html" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (!isTimeout(error) || attempt + 1 >= maxAttempts) throw new Error(`Trending request failed for ${period}`);
      await sleep(boundedDelay([2000, 8000][attempt], maxRetryDelay));
      continue;
    }
    if (response.ok) return response.text();
    if (!shouldRetry(response) || attempt + 1 >= maxAttempts) {
      throw new Error(`Trending request returned ${response.status} for ${period}`);
    }
    await sleep(retryDelay(response, attempt, maxRetryDelay));
  }
  throw new Error(`Trending request failed for ${period}`);
}

async function readOptionalJson(filePath, fallback) {
  try {
    return parseJsonStrict(await readFile(filePath), path.basename(filePath), 16 * 1024 * 1024);
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
}

export async function runTrendingUpdate({
  check = false,
  rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  token = "",
  env = process.env,
  context,
} = {}) {
  validateRunContext(context);
  const pagePath = path.join(rootDir, "index.html");
  const cachePath = path.join(rootDir, "data", "enrichment-cache.json");
  const membershipPath = path.join(rootDir, "data", "membership-history.json");
  const catalogPath = path.join(rootDir, "data", "catalog.json");
  const latestPath = path.join(rootDir, "data", "latest.json");

  const [pageHtml, existingCache, existingMembership] = await Promise.all([
    readFile(pagePath, "utf8"),
    readOptionalJson(cachePath, {}),
    readOptionalJson(membershipPath, null),
  ]);

  const periods = Object.fromEntries(await Promise.all(Object.keys(PERIODS).map(async period => [
    period,
    parseTrendingHtml(await fetchTrendingPage(period, { fetchImpl, sleep }), period),
  ])));
  const discovered = mergeTrendingPeriods(periods);
  const facts = await enrichTrendingRepositories(discovered, {
    fetchImpl,
    sleep,
    token,
    includeLatestRelease: true,
    includeReadmeBody: true,
    includeVariantBody: true,
    concurrency: FACT_CONCURRENCY,
  });

  const circuitBreaker = { tripped: false, reason: null, warned: false };
  const enrichedPairs = await mapWithConcurrency(facts, ENRICHMENT_CONCURRENCY, async fact => {
    const key = fact.slug.toLowerCase();
    const enriched = await enrichRepositorySummary({
      fact,
      readmeMarkdown: fact.readme_markdown ?? "",
      cache: existingCache,
      env,
      fetchImpl,
      sleep,
      now: () => context.observedAtUtc,
      circuitBreaker,
    });
    return { key, slug: fact.slug, enriched };
  });

  const nextCacheRaw = { ...existingCache };
  const activeKeys = new Set();
  const summaryResults = new Map();
  const statusCounts = { verified: 0, retained: 0, degraded: 0 };
  for (const { key, slug, enriched } of enrichedPairs) {
    activeKeys.add(key);
    summaryResults.set(key, enriched);
    statusCounts[enriched.status] = (statusCounts[enriched.status] ?? 0) + 1;
    if (enriched.cacheEntry) {
      nextCacheRaw[key] = enriched.cacheEntry;
    } else {
      delete nextCacheRaw[key];
    }
    if (!enriched.systemicError && enriched.status === "degraded" && enriched.fallbackReason && env?.OPENAI_API_KEY?.trim()) {
      process.stderr.write(`::warning::Summary degraded for ${slug}: ${enriched.fallbackReason}\n`);
    }
  }
  if (circuitBreaker.tripped && !circuitBreaker.warned) {
    circuitBreaker.warned = true;
    process.stderr.write(`::warning::OpenAI enrichment circuit breaker tripped: ${circuitBreaker.reason}\n`);
  }
  const nextCache = pruneEnrichmentCache(nextCacheRaw, activeKeys, context.observedAtUtc);

  const { history: nextMembership, statusBySlug } = updateMembershipHistory(existingMembership, facts, context);
  const catalog = buildCatalogDocument({
    facts,
    latestReleases: facts.latestReleases,
    statusBySlug,
    summaryResults,
    membershipHistory: nextMembership,
    context,
  });
  const summaryFiles = buildSummaryFiles({ facts, summaryResults, context });
  const latest = buildLatestFromCatalog(catalog);
  const nextPageHtml = updateIndexHtmlMarkers(pageHtml, {
    repos: catalog.repos,
    statsDate: context.statsDateKst,
  });

  const writes = [
    { path: catalogPath, content: JSON.stringify(catalog) },
    { path: latestPath, content: JSON.stringify(latest) },
    { path: cachePath, content: JSON.stringify(nextCache) },
    { path: membershipPath, content: JSON.stringify(nextMembership) },
    { path: pagePath, content: nextPageHtml },
    ...SUMMARY_LOCALES.map(locale => ({
      path: path.join(rootDir, "data", "summaries", `${locale}.json`),
      content: JSON.stringify(summaryFiles[locale]),
    })),
    ...facts.map(fact => ({
      path: path.join(rootDir, "data", "readmes", slugToFile(fact.slug)),
      content: JSON.stringify(buildReadmeCacheEntry(fact)),
    })),
  ];

  let prunedReadmes = 0;
  if (!check) {
    await atomicWriteFiles(writes);
    prunedReadmes = await pruneOrphanReadmes(rootDir, facts);
  }

  return {
    changed: true,
    repos: catalog.repos,
    requestCount: facts.requestCount,
    statsDate: context.statsDateKst,
    snapshotId: context.snapshotId,
    summaryCounts: statusCounts,
    prunedReadmes,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--check") || args.filter(arg => arg === "--check").length > 1) {
    throw new Error("Usage: node scripts/update-trending.mjs [--check]");
  }
  const check = args.includes("--check");
  const result = await runTrendingUpdate({
    check,
    token: process.env.GITHUB_TOKEN ?? "",
    env: process.env,
    context: readRunContext(process.env),
  });
  const counts = result.summaryCounts;
  console.log(`${check ? "Validated" : "Updated"}: ${result.repos.length} repositories for ${result.statsDate} (Asia/Seoul) [verified=${counts.verified} retained=${counts.retained} degraded=${counts.degraded}]`);
}
