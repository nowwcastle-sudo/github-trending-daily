import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseJsonStrict, validateCatalogDocument } from "./build-pages-artifact.mjs";
import { atomicWriteFiles } from "./lib/fs-utils.mjs";

export const SITE_URL = "https://nowwcastle-sudo.github.io/github-trending-daily/";
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const NOSCRIPT_START = "<!-- GENERATED:TRENDING-NOSCRIPT:START -->";
const NOSCRIPT_END = "<!-- GENERATED:TRENDING-NOSCRIPT:END -->";
const JSONLD_START = "<!-- GENERATED:TRENDING-JSONLD:START -->";
const JSONLD_END = "<!-- GENERATED:TRENDING-JSONLD:END -->";
const DATE_START = "<!-- GENERATED:TRENDING-DATE:START -->";
const DATE_END = "<!-- GENERATED:TRENDING-DATE:END -->";

const ALLOWED_CRAWLERS = Object.freeze([
  "Googlebot",
  "Bingbot",
  "Yeti",
  "GPTBot",
  "OAI-SearchBot",
  "ClaudeBot",
  "Claude-SearchBot",
  "PerplexityBot",
  "Google-Extended",
  "Applebot-Extended",
]);

function resolveSummariesMap(summariesInput) {
  if (!summariesInput || typeof summariesInput !== "object") return {};
  if (summariesInput.summaries && typeof summariesInput.summaries === "object") {
    return summariesInput.summaries;
  }
  return summariesInput;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeXml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function clipText(value, limit = 180) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text || text.length <= limit) return text;
  const sliced = text.slice(0, limit);
  const boundary = sliced.lastIndexOf(" ");
  return `${(boundary > 0 ? sliced.slice(0, boundary) : sliced).trimEnd()}…`;
}

function formatGains(repo) {
  const parts = [];
  if (Number.isFinite(repo.stars_daily)) parts.push(`+${repo.stars_daily.toLocaleString("en-US")} today`);
  if (Number.isFinite(repo.stars_weekly)) parts.push(`+${repo.stars_weekly.toLocaleString("en-US")} this week`);
  if (Number.isFinite(repo.stars_monthly)) parts.push(`+${repo.stars_monthly.toLocaleString("en-US")} this month`);
  return parts.join(", ");
}

export function renderRobotsTxt() {
  const lines = [
    "User-agent: *",
    "Allow: /",
    "",
  ];
  for (const bot of ALLOWED_CRAWLERS) {
    lines.push(`User-agent: ${bot}`, "Allow: /", "");
  }
  lines.push(`Sitemap: ${SITE_URL}sitemap.xml`, "");
  return lines.join("\n");
}

export function renderSitemapXml(catalog) {
  const lastmod = catalog.statsDate;
  const urls = [
    { loc: SITE_URL, changefreq: "daily", priority: "1.0" },
    { loc: `${SITE_URL}llms.txt`, changefreq: "daily", priority: "0.8" },
    { loc: `${SITE_URL}llms-full.txt`, changefreq: "daily", priority: "0.7" },
    { loc: `${SITE_URL}feed.xml`, changefreq: "daily", priority: "0.7" },
    { loc: `${SITE_URL}changes.xml`, changefreq: "daily", priority: "0.6" },
  ];
  const entries = urls.map(entry => [
    "  <url>",
    `    <loc>${escapeXml(entry.loc)}</loc>`,
    `    <lastmod>${escapeXml(lastmod)}</lastmod>`,
    `    <changefreq>${entry.changefreq}</changefreq>`,
    `    <priority>${entry.priority}</priority>`,
    "  </url>",
  ].join("\n"));

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries,
    "</urlset>",
    "",
  ].join("\n");
}

export function renderLlmsTxt(catalog, summariesInput = {}) {
  const summaries = resolveSummariesMap(summariesInput);
  const topRepos = catalog.repos.slice(0, 20);
  const lines = [
    "# GITHUB INSIGHT",
    "",
    "> Daily GitHub Trending repository intelligence dashboard with README-grounded summaries, star velocity telemetry, health scores, and five-locale UI/summary support (en, ko, zh-CN, es, ja).",
    "",
    `Latest snapshot: \`${catalog.snapshotId}\` (${catalog.statsDate} Asia/Seoul, generated \`${catalog.generatedAt}\`, ${catalog.repos.length} repositories).`,
    "",
    "## Feeds & Data",
    "",
    `- [Complete LLM Catalog](${SITE_URL}llms-full.txt): Full structured details, health metrics, install commands, and English summaries for all ${catalog.repos.length} trending repositories`,
    `- [Structured Catalog JSON](${SITE_URL}data/catalog.json): Machine-readable repository metrics, classification tags, and provenance fields`,
    `- [Current Repositories Atom Feed](${SITE_URL}feed.xml): Atom 1.0 feed of the active trending repository snapshot`,
    `- [New & Re-entered Atom Feed](${SITE_URL}changes.xml): Atom 1.0 feed of new and re-entered trending repositories`,
    `- [XML Sitemap](${SITE_URL}sitemap.xml): Search crawler sitemap for all public endpoints`,
    "",
    `## Current Trending Snapshot (${catalog.statsDate})`,
    "",
  ];

  for (const repo of topRepos) {
    const summary = summaries[repo.slug];
    const meta = [
      repo.lang || "Multi-language",
      `${Number(repo.stars ?? 0).toLocaleString("en-US")} stars`,
    ];
    const gainText = formatGains(repo);
    if (gainText) meta.push(gainText);
    if (Array.isArray(repo.field_tags) && repo.field_tags.length > 0) {
      meta.push(`fields: ${repo.field_tags.join("/")}`);
    }
    if (Array.isArray(repo.form_tags) && repo.form_tags.length > 0) {
      meta.push(`forms: ${repo.form_tags.join("/")}`);
    }
    const summaryLine = clipText(summary?.goal || repo.desc || repo.name, 160);
    lines.push(`- [${repo.slug}](https://github.com/${repo.slug}) (${meta.join(" · ")}): ${summaryLine}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderLlmsFullTxt(catalog, summariesInput = {}) {
  const summaries = resolveSummariesMap(summariesInput);
  const lines = [
    "# GITHUB INSIGHT — Full Trending Catalog",
    "",
    "> Complete repository metadata, classification tags, health telemetry, installation commands, and README-grounded English summaries for the active GitHub Trending snapshot.",
    "",
    `- Canonical URL: ${SITE_URL}`,
    `- Snapshot ID: ${catalog.snapshotId}`,
    `- Stats Date (Asia/Seoul): ${catalog.statsDate}`,
    `- Generated At (UTC): ${catalog.generatedAt}`,
    `- Total Repositories: ${catalog.repos.length}`,
    "",
  ];

  for (let index = 0; index < catalog.repos.length; index += 1) {
    const repo = catalog.repos[index];
    const summary = summaries[repo.slug] ?? null;
    const gains = formatGains(repo) || "none";
    const license = repo.license_spdx && repo.license_spdx !== "NOASSERTION" ? repo.license_spdx : "Unspecified";
    const fields = Array.isArray(repo.field_tags) && repo.field_tags.length ? repo.field_tags.join(", ") : "unclassified";
    const forms = Array.isArray(repo.form_tags) && repo.form_tags.length ? repo.form_tags.join(", ") : "none";

    lines.push(
      `## ${index + 1}. ${repo.slug}`,
      "",
      `- Repository: https://github.com/${repo.slug}`,
      `- Description: ${repo.desc || repo.name}`,
      `- Primary Language: ${repo.lang || "Multi-language"}`,
      `- Stars / Forks / Open Issues: ${Number(repo.stars ?? 0).toLocaleString("en-US")} / ${Number(repo.forks ?? 0).toLocaleString("en-US")} / ${Number(repo.issues ?? 0).toLocaleString("en-US")}`,
      `- Period Gains: ${gains}`,
      `- Classification: fields=[${fields}] forms=[${forms}] docs_list=${Boolean(repo.is_docs_list)}`,
      `- License: ${license}`,
      `- Latest Push / Release: ${repo.pushed_at ?? "unknown"} / ${repo.latest_release ?? "none"}`,
      `- Health Score: ${Number.isFinite(repo.health_score) ? `${repo.health_score}/100` : "n/a"}`,
    );
    if (repo.install_command) {
      lines.push(`- Install CLI: \`${repo.install_command}\``);
    }
    if (summary && repo.summary_status !== "held") {
      if (summary.goal) lines.push(`- Goal: ${summary.goal}`);
      if (summary.usage) lines.push(`- Usage: ${summary.usage}`);
      if (summary.pros) lines.push(`- Pros: ${summary.pros}`);
      if (summary.cons) lines.push(`- Cons: ${summary.cons}`);
      if (summary.fit) lines.push(`- Fit: ${summary.fit}`);
    } else {
      lines.push(`- Summary Status: ${repo.summary_status}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function renderRichItemListJsonLd(catalog, summariesInput = {}) {
  const summaries = resolveSummariesMap(summariesInput);
  const repos = Array.isArray(catalog?.repos) ? catalog.repos : [];
  const payload = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "GITHUB INSIGHT — Trending repositories",
    itemListOrder: "https://schema.org/ItemListOrderAscending",
    numberOfItems: repos.length,
    itemListElement: repos.map((repo, index) => {
      const summary = summaries[repo.slug];
      const description = clipText(summary?.goal || repo.desc || "", 220);
      const item = {
        "@type": "SoftwareSourceCode",
        name: repo.slug,
        url: `https://github.com/${repo.slug}`,
        codeRepository: `https://github.com/${repo.slug}`,
      };
      if (description) item.description = description;
      if (repo.lang) item.programmingLanguage = repo.lang;
      if (repo.license_spdx && repo.license_spdx !== "NOASSERTION") item.license = repo.license_spdx;
      return {
        "@type": "ListItem",
        position: index + 1,
        url: `https://github.com/${repo.slug}`,
        name: repo.name,
        item,
      };
    }),
  };
  const json = JSON.stringify(payload).replaceAll("</", "<\\/");
  return `<script type="application/ld+json">${json}</script>`;
}

export function renderRichNoscriptList(catalog, summariesInput = {}) {
  const summaries = resolveSummariesMap(summariesInput);
  const repos = Array.isArray(catalog?.repos) ? catalog.repos : [];
  const items = repos.map(repo => {
    const summary = summaries[repo.slug];
    const line = clipText(summary?.goal || repo.desc || "", 160);
    const meta = [];
    if (repo.lang) meta.push(repo.lang);
    meta.push(`${Number(repo.stars ?? 0).toLocaleString("en-US")} ★`);
    const link = `<a href="https://github.com/${escapeHtml(repo.slug)}" rel="noopener">${escapeHtml(repo.slug)}</a>`;
    return `<li>${link} (${escapeHtml(meta.join(" · "))})${line ? ` — ${escapeHtml(line)}` : ""}</li>`;
  });
  return `<ol class="noscript-list">\n${items.join("\n")}\n</ol>`;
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

function extractMarkedRegion(value, start, end, name) {
  const starts = value.split(start).length - 1;
  const ends = value.split(end).length - 1;
  if (starts !== 1 || ends !== 1) throw new Error(`Expected exactly one ${name} marker pair`);
  const from = value.indexOf(start);
  const to = value.indexOf(end, from + start.length);
  if (to < from) throw new Error(`Invalid ${name} marker order`);
  return value.slice(from + start.length, to).trim();
}

export function validatePngOgImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || bytes.length > 100 * 1024) {
    throw new Error("og-image.png has invalid file size");
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("og-image.png has invalid PNG signature");
  }
  if (bytes.subarray(12, 16).toString("ascii") !== "IHDR") {
    throw new Error("og-image.png missing IHDR chunk");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width !== 1200 || height !== 630) {
    throw new Error(`og-image.png dimensions must be 1200x630, got ${width}x${height}`);
  }
  return { width, height, bytes: bytes.length };
}

export function updateIndexHtmlSeoMarkers(pageHtml, catalog, summariesMap) {
  let next = replaceMarkedRegion(
    pageHtml,
    NOSCRIPT_START,
    NOSCRIPT_END,
    "noscript list",
    renderRichNoscriptList(catalog, summariesMap),
  );
  next = replaceMarkedRegion(
    next,
    JSONLD_START,
    JSONLD_END,
    "ItemList",
    renderRichItemListJsonLd(catalog, summariesMap),
  );
  next = replaceMarkedRegion(
    next,
    DATE_START,
    DATE_END,
    "date",
    `<time id="lastUpdated" datetime="${catalog.statsDate}">${catalog.statsDate} (Asia/Seoul)</time>`,
  );
  return next;
}

export async function generateSeoAssets({ rootDir = REPOSITORY_ROOT, validateOnly = false } = {}) {
  const catalogPath = path.join(rootDir, "data", "catalog.json");
  const enSummariesPath = path.join(rootDir, "data", "summaries", "en.json");
  const indexPath = path.join(rootDir, "index.html");
  const robotsPath = path.join(rootDir, "robots.txt");
  const sitemapPath = path.join(rootDir, "sitemap.xml");
  const llmsPath = path.join(rootDir, "llms.txt");
  const llmsFullPath = path.join(rootDir, "llms-full.txt");
  const ogImagePath = path.join(rootDir, "og-image.png");

  const [catalogRaw, enSummariesRaw, indexHtml] = await Promise.all([
    readFile(catalogPath),
    readFile(enSummariesPath),
    readFile(indexPath, "utf8"),
  ]);

  const catalog = validateCatalogDocument(parseJsonStrict(catalogRaw, "catalog JSON"));
  const enSummariesFile = parseJsonStrict(enSummariesRaw, "en summaries JSON");
  const summariesMap = resolveSummariesMap(enSummariesFile);

  const expectedRobots = renderRobotsTxt();
  const expectedSitemap = renderSitemapXml(catalog);
  const expectedLlms = renderLlmsTxt(catalog, summariesMap);
  const expectedLlmsFull = renderLlmsFullTxt(catalog, summariesMap);
  const expectedNoscript = renderRichNoscriptList(catalog, summariesMap);
  const expectedJsonLd = renderRichItemListJsonLd(catalog, summariesMap);
  const expectedDate = `<time id="lastUpdated" datetime="${catalog.statsDate}">${catalog.statsDate} (Asia/Seoul)</time>`;

  if (validateOnly) {
    const [robotsActual, sitemapActual, llmsActual, llmsFullActual, ogBytes] = await Promise.all([
      readFile(robotsPath, "utf8"),
      readFile(sitemapPath, "utf8"),
      readFile(llmsPath, "utf8"),
      readFile(llmsFullPath, "utf8"),
      readFile(ogImagePath),
    ]);
    validatePngOgImage(ogBytes);
    if (robotsActual !== expectedRobots) throw new Error("robots.txt is out of sync");
    if (sitemapActual !== expectedSitemap) throw new Error("sitemap.xml is out of sync");
    if (llmsActual !== expectedLlms) throw new Error("llms.txt is out of sync");
    if (llmsFullActual !== expectedLlmsFull) throw new Error("llms-full.txt is out of sync");
    if (extractMarkedRegion(indexHtml, NOSCRIPT_START, NOSCRIPT_END, "noscript list") !== expectedNoscript) {
      throw new Error("index.html GENERATED:TRENDING-NOSCRIPT is out of sync");
    }
    if (extractMarkedRegion(indexHtml, JSONLD_START, JSONLD_END, "ItemList") !== expectedJsonLd) {
      throw new Error("index.html GENERATED:TRENDING-JSONLD is out of sync");
    }
    if (extractMarkedRegion(indexHtml, DATE_START, DATE_END, "date") !== expectedDate) {
      throw new Error("index.html GENERATED:TRENDING-DATE is out of sync");
    }
    return { changed: false, validated: true, statsDate: catalog.statsDate, repos: catalog.repos.length };
  }

  const nextIndexHtml = updateIndexHtmlSeoMarkers(indexHtml, catalog, summariesMap);
  const candidates = [
    { path: robotsPath, content: expectedRobots },
    { path: sitemapPath, content: expectedSitemap },
    { path: llmsPath, content: expectedLlms },
    { path: llmsFullPath, content: expectedLlmsFull },
    { path: indexPath, content: nextIndexHtml },
  ];

  const changedEntries = [];
  for (const entry of candidates) {
    let existing = null;
    try {
      existing = await readFile(entry.path, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (existing !== entry.content) {
      changedEntries.push(entry);
    }
  }

  if (changedEntries.length > 0) {
    await atomicWriteFiles(changedEntries);
  }
  return {
    changed: changedEntries.length > 0,
    written: changedEntries.length,
    statsDate: catalog.statsDate,
    repos: catalog.repos.length,
  };
}

function parseCliArgs(argv) {
  let validateOnly = false;
  let rootDir = REPOSITORY_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--validate-only") {
      validateOnly = true;
    } else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) throw new Error("Usage: node scripts/generate-seo-assets.mjs [--validate-only] [--root DIR]");
      rootDir = path.resolve(value);
      i += 1;
    } else {
      throw new Error("Usage: node scripts/generate-seo-assets.mjs [--validate-only] [--root DIR]");
    }
  }
  return { validateOnly, rootDir };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = parseCliArgs(process.argv.slice(2));
  generateSeoAssets(args).then(result => {
    if (args.validateOnly) {
      console.log(`seo_validated=repos:${result.repos} date:${result.statsDate}`);
    } else {
      console.log(`seo_changed=${result.changed} written=${result.written} repos=${result.repos}`);
    }
  }).catch(error => {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  });
}
