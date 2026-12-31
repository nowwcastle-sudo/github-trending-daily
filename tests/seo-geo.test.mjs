import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  SITE_URL,
  generateSeoAssets,
  renderLlmsFullTxt,
  renderLlmsTxt,
  renderRichItemListJsonLd,
  renderRichNoscriptList,
  renderRobotsTxt,
  renderSitemapXml,
  validatePngOgImage,
} from "../scripts/generate-seo-assets.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function sampleCatalog() {
  return {
    version: 1,
    snapshotId: "20261231030747-f73b966abf020c83",
    generatedAt: "2026-12-31T03:07:47.342Z",
    statsDate: "2026-12-31",
    exited: [],
    repos: [
      {
        slug: "acme/alpha",
        name: "acme / alpha",
        desc: "Fast terminal inspector </script>",
        lang: "Rust",
        color: "#dea584",
        topics: ["cli"],
        stars: 1234,
        forks: 55,
        issues: 12,
        contributors: 8,
        pushed_at: "2026-12-30",
        latest_release: "2026-12-20",
        rank_daily: 1,
        rank_weekly: null,
        rank_monthly: null,
        stars_daily: 321,
        stars_weekly: null,
        stars_monthly: null,
        tag_rule_version: 2,
        field_tags: ["dev-tools"],
        form_tags: ["cli"],
        is_docs_list: false,
        summary_status: "verified",
        membership_status: "new",
        signal: null,
        license_spdx: "MIT",
        health_score: 88,
        install_command: "cargo install acme-alpha",
      },
      {
        slug: "acme/beta",
        name: "acme / beta",
        desc: "Language-less helper",
        lang: "",
        color: "#8b949e",
        topics: [],
        stars: 42,
        forks: 1,
        issues: 0,
        contributors: 1,
        pushed_at: "2026-12-28",
        latest_release: null,
        rank_daily: 2,
        rank_weekly: null,
        rank_monthly: null,
        stars_daily: 10,
        stars_weekly: null,
        stars_monthly: null,
        tag_rule_version: 2,
        field_tags: ["productivity"],
        form_tags: [],
        is_docs_list: false,
        summary_status: "held",
        membership_status: "stayed",
        signal: null,
        license_spdx: null,
        health_score: 41,
        install_command: null,
      },
    ],
  };
}

const sampleSummaries = {
  "acme/alpha": {
    goal: "Inspect logs quickly from any shell.",
    usage: "Run `cargo install acme-alpha`.",
    pros: "Zero runtime overhead.",
    cons: "Requires Rust 1.80+.",
    fit: "Systems engineers.",
  },
  "acme/beta": {
    goal: "Should not appear when held",
  },
};

test("renderRobotsTxt permits major search and AI answer crawlers and links sitemap", () => {
  const robots = renderRobotsTxt();
  for (const token of [
    "User-agent: *",
    "Allow: /",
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
    `Sitemap: ${SITE_URL}sitemap.xml`,
  ]) {
    assert.ok(robots.includes(token), `robots.txt missing ${token}`);
  }
});

test("renderSitemapXml outputs valid sitemap URLs with catalog.statsDate", () => {
  const catalog = sampleCatalog();
  const xml = renderSitemapXml(catalog);
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
  assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  for (const loc of [SITE_URL, `${SITE_URL}llms.txt`, `${SITE_URL}llms-full.txt`, `${SITE_URL}feed.xml`, `${SITE_URL}changes.xml`]) {
    assert.ok(xml.includes(`<loc>${loc}</loc>`), `sitemap.xml missing ${loc}`);
  }
  assert.ok(xml.includes(`<lastmod>${catalog.statsDate}</lastmod>`));
});

test("renderLlmsTxt and renderLlmsFullTxt follow llmstxt.org format and respect held status", () => {
  const catalog = sampleCatalog();
  const llms = renderLlmsTxt(catalog, sampleSummaries);
  assert.match(llms, /^# GITHUB INSIGHT\n\n> /);
  assert.ok(llms.includes("## Feeds & Data"));
  assert.ok(llms.includes(`## Current Trending Snapshot (${catalog.statsDate})`));
  assert.ok(llms.includes("[acme/alpha](https://github.com/acme/alpha)"));
  assert.ok(llms.includes("Inspect logs quickly from any shell."));

  const full = renderLlmsFullTxt(catalog, sampleSummaries);
  assert.ok(full.includes("## 1. acme/alpha"));
  assert.ok(full.includes("- Install CLI: `cargo install acme-alpha`"));
  assert.ok(full.includes("- Goal: Inspect logs quickly from any shell."));
  assert.ok(full.includes("## 2. acme/beta"));
  assert.ok(full.includes("- Summary Status: held"));
  assert.equal(full.includes("Should not appear when held"), false);
});

test("renderRichItemListJsonLd outputs SoftwareSourceCode items without undefined fields and escapes closing script tags", () => {
  const html = renderRichItemListJsonLd(sampleCatalog(), sampleSummaries);
  assert.match(html, /^<script type="application\/ld\+json">[\s\S]*<\/script>$/);
  const jsonText = html.replace(/^<script type="application\/ld\+json">/, "").replace(/<\/script>$/, "").replaceAll("<\\/", "</");
  assert.equal(html.includes("</script></script>"), false);
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed["@type"], "ItemList");
  assert.equal(parsed.numberOfItems, 2);
  const first = parsed.itemListElement[0].item;
  assert.equal(first["@type"], "SoftwareSourceCode");
  assert.equal(first.name, "acme/alpha");
  assert.equal(first.programmingLanguage, "Rust");
  assert.equal(first.license, "MIT");
  assert.equal(first.codeRepository, "https://github.com/acme/alpha");

  const second = parsed.itemListElement[1].item;
  assert.equal(Object.hasOwn(second, "programmingLanguage"), false);
  assert.equal(Object.hasOwn(second, "license"), false);
});

test("renderRichNoscriptList renders slug, language, stars, and 1-line summary safely", () => {
  const html = renderRichNoscriptList(sampleCatalog(), sampleSummaries);
  assert.ok(html.includes('<a href="https://github.com/acme/alpha" rel="noopener">acme/alpha</a>'));
  assert.ok(html.includes("(Rust · 1,234 ★)"));
  assert.ok(html.includes("Inspect logs quickly from any shell."));
  assert.ok(html.includes("(42 ★)"));
});

test("og-image.png passes PNG signature and 1200x630 IHDR validation", async () => {
  const bytes = await readFile(path.join(ROOT, "og-image.png"));
  const info = validatePngOgImage(bytes);
  assert.equal(info.width, 1200);
  assert.equal(info.height, 630);
  assert.ok(info.bytes > 1000 && info.bytes < 100 * 1024);

  assert.throws(() => validatePngOgImage(Buffer.from("not-a-png")), /invalid file size|invalid PNG signature/);
  const wrongDim = Buffer.from(bytes);
  wrongDim.writeUInt32BE(800, 16);
  assert.throws(() => validatePngOgImage(wrongDim), /1200x630/);
});

test("index.html includes SEO/GEO meta tags, Dataset @graph JSON-LD, and live catalog validation", async () => {
  const html = await readFile(path.join(ROOT, "index.html"), "utf8");
  for (const snippet of [
    '<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1">',
    '<meta name="author" content="GITHUB INSIGHT">',
    `<meta property="og:image" content="${SITE_URL}og-image.png">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:image" content="${SITE_URL}og-image.png">`,
    `<link rel="sitemap" type="application/xml" title="Sitemap" href="${SITE_URL}sitemap.xml">`,
    `<link rel="alternate" type="text/plain" title="LLM Context" href="${SITE_URL}llms.txt">`,
  ]) {
    assert.ok(html.includes(snippet), `index.html missing ${snippet}`);
  }

  const ldScripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
  assert.equal(ldScripts.length, 2);
  const graph = ldScripts[0]["@graph"];
  assert.ok(Array.isArray(graph));
  const website = graph.find(node => node["@type"] === "WebSite");
  const dataset = graph.find(node => node["@type"] === "Dataset");
  assert.ok(website?.potentialAction?.["@type"] === "SearchAction");
  assert.equal(dataset?.isAccessibleForFree, true);
  assert.ok(Array.isArray(dataset?.inLanguage) && dataset.inLanguage.length === 5);
  assert.ok(dataset?.distribution?.some(d => d.contentUrl === `${SITE_URL}data/catalog.json`));
  assert.ok(dataset?.distribution?.some(d => d.contentUrl === `${SITE_URL}llms.txt`));
  assert.equal(ldScripts[1]["@type"], "ItemList");
  assert.equal(ldScripts[1].itemListElement[0].item["@type"], "SoftwareSourceCode");

  const cli = spawnSync(process.execPath, ["scripts/generate-seo-assets.mjs", "--validate-only"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^seo_validated=repos:\d+ date:\d{4}-\d{2}-\d{2}/);
});

test("generateSeoAssets regenerates stale outputs and stays idempotent in isolation", async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), "seo-geo-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  await cp(path.join(ROOT, "data", "catalog.json"), path.join(tmp, "data", "catalog.json"), { recursive: true });
  await cp(path.join(ROOT, "data", "summaries", "en.json"), path.join(tmp, "data", "summaries", "en.json"), { recursive: true });
  await cp(path.join(ROOT, "index.html"), path.join(tmp, "index.html"));
  await cp(path.join(ROOT, "og-image.png"), path.join(tmp, "og-image.png"));

  const first = await generateSeoAssets({ rootDir: tmp });
  assert.equal(first.changed, true);
  const second = await generateSeoAssets({ rootDir: tmp });
  assert.equal(second.changed, false);
  const validated = await generateSeoAssets({ rootDir: tmp, validateOnly: true });
  assert.equal(validated.validated, true);

  await writeFile(path.join(tmp, "llms.txt"), "stale\n", "utf8");
  await assert.rejects(() => generateSeoAssets({ rootDir: tmp, validateOnly: true }), /llms\.txt is out of sync/);
});
