import "./typesafe-stub.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createRunContext } from "../scripts/run-context.mjs";
import {
  buildCatalogDocument,
  buildReadmeCacheEntry,
  buildSummaryFiles,
  enrichTrendingRepositories,
  fetchCanonicalReadme,
  fetchReadmeVariants,
  fetchRepositoryFacts,
  mergeTrendingPeriods,
  parseTrendingHtml,
  renderItemListJsonLd,
  renderNoscriptList,
  runTrendingUpdate,
  updateIndexHtmlMarkers,
  updateMembershipHistory,
} from "../scripts/update-trending.mjs";

const fixture = name => readFile(new URL(`fixtures/${name}`, import.meta.url), "utf8");
const jsonResponse = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", ...headers },
});

function buildTrendingHtml(periodLabel, slugs) {
  return slugs.map((slug, i) => `
    <article class="Box-row">
      <h2><a href="/${slug}">${slug}</a></h2>
      <span class="repo-language-color" style="background-color: #3572a5"></span>
      <span>${100 + i} stars ${periodLabel}</span>
    </article>
  `).join("\n");
}

function makeMockFetch({ slugs, readmeMarkdown = "# Project\n\n```bash\nnpm install acme\n```", anthropicCalls = [] } = {}) {
  const readmeB64 = Buffer.from(readmeMarkdown, "utf8").toString("base64");
  const blobSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  return async (url, init) => {
    const u = String(url);
    if (u === "https://github.com/trending?since=daily") {
      return new Response(buildTrendingHtml("today", slugs), { status: 200 });
    }
    if (u === "https://github.com/trending?since=weekly") {
      return new Response(buildTrendingHtml("this week", slugs), { status: 200 });
    }
    if (u === "https://github.com/trending?since=monthly") {
      return new Response(buildTrendingHtml("this month", slugs), { status: 200 });
    }
    if (u === "https://api.anthropic.com/v1/messages") {
      anthropicCalls.push({ url: u, init });
      return new Response("unexpected live call", { status: 500 });
    }
    const parsed = new URL(u);
    const match = /^\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(parsed.pathname);
    if (!match) return jsonResponse(404, {});
    const slug = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
    const rest = match[3];
    if (rest === "") {
      return jsonResponse(200, {
        full_name: slug,
        description: `Desc for ${slug}`,
        language: "Python",
        archived: false,
        fork: false,
        default_branch: "main",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-12-25T00:00:00Z",
        pushed_at: "2026-12-25T00:00:00Z",
        license: { spdx_id: "MIT" },
        topics: ["ai", "cli"],
        stargazers_count: 500,
        forks_count: 20,
        open_issues_count: 3,
        subscribers_count: 10,
        watchers_count: 15,
      });
    }
    if (rest === "/contributors") {
      return jsonResponse(200, [{ login: "alice" }]);
    }
    if (rest.startsWith("/commits/")) {
      return jsonResponse(200, { sha: headSha });
    }
    if (rest === "/readme") {
      return jsonResponse(200, { encoding: "base64", path: "README.md", sha: blobSha, content: readmeB64 });
    }
    if (rest === `/git/blobs/${blobSha}`) {
      return jsonResponse(200, { sha: blobSha, encoding: "base64", content: readmeB64 });
    }
    if (rest === `/git/trees/${headSha}`) {
      return jsonResponse(200, { truncated: false, tree: [{ path: "README.md", mode: "100644", type: "blob", sha: blobSha }] });
    }
    if (rest === "/releases/latest") {
      return jsonResponse(404, {});
    }
    return jsonResponse(404, {});
  };
}

test("canonical README uses API path and immutable blob SHA", async () => {
  const readme = JSON.parse(await fixture("github-readme.json"));
  const result = await fetchCanonicalReadme("Owner/Repo", {
    fetchImpl: async url => url.endsWith(`/git/blobs/${readme.sha}`)
      ? jsonResponse(200, { sha: readme.sha, encoding: "base64", content: readme.content })
      : jsonResponse(200, readme),
  });
  assert.equal(result.path, "docs/README.rst");
  assert.equal(result.blobSha, "a".repeat(40));
  assert.equal(result.status, "present");
  assert.equal(result.markdown, "# Repo\n\nCanonical readme.");
  assert.match(result.contentSha256, /^[a-f0-9]{64}$/);
});

test("canonical README rejects a mutable contents/blob mismatch", async () => {
  const readme = JSON.parse(await fixture("github-readme.json"));
  let calls = 0;
  await assert.rejects(fetchCanonicalReadme("Owner/Repo", {
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse(200, readme)
        : jsonResponse(200, {
          sha: readme.sha,
          encoding: "base64",
          content: Buffer.from("# Different immutable blob").toString("base64"),
        });
    },
  }), /README|blob|identity/i);
});

test("README variants are frozen from the README directory tree", async () => {
  const canonical = { status: "present", path: "docs/README.md" };
  const markdown = "# 저장소\n\n한국어 안내";
  const variants = await fetchReadmeVariants("Owner/Repo", "b".repeat(40), canonical, {
    fetchImpl: async url => {
      if (url.includes(`/git/trees/${"b".repeat(40)}`)) {
        return jsonResponse(200, {
          truncated: false,
          tree: [{ path: "docs", mode: "040000", type: "tree", sha: "d".repeat(40) }],
        });
      }
      if (url.includes(`/git/trees/${"d".repeat(40)}`)) {
        return jsonResponse(200, {
          truncated: false,
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: "a".repeat(40) },
            { path: "README.ko.md", mode: "100644", type: "blob", sha: "c".repeat(40) },
          ],
        });
      }
      return jsonResponse(200, { sha: "c".repeat(40), encoding: "base64", content: Buffer.from(markdown).toString("base64") });
    },
  });
  assert.deepEqual(variants, [{
    locale: "ko",
    path: "docs/README.ko.md",
    blob_sha: "c".repeat(40),
    content_sha256: createHash("sha256").update(markdown).digest("hex"),
  }]);
});

test("buildReadmeCacheEntry stores markdown <= 200 KB and sets null (never truncates) above 200 KB", () => {
  const small = buildReadmeCacheEntry({
    slug: "owner/small",
    default_branch_head_sha: "b".repeat(40),
    readme_locale: null,
    readme_path: "README.md",
    readme_blob_sha: "a".repeat(40),
    readme_content_sha256: "c".repeat(64),
    readme_markdown: "Hello",
    readme_variants: [],
  });
  assert.equal(small.canonical.markdown, "Hello");

  const oversized = buildReadmeCacheEntry({
    slug: "owner/huge",
    default_branch_head_sha: "b".repeat(40),
    readme_locale: null,
    readme_path: "README.md",
    readme_blob_sha: "a".repeat(40),
    readme_content_sha256: "c".repeat(64),
    readme_markdown: "x".repeat(200 * 1024 + 1),
    readme_variants: [{ locale: "ja", path: "README.ja.md", blob_sha: "d".repeat(40), content_sha256: "e".repeat(64), markdown: "y".repeat(200 * 1024 + 1) }],
  });
  assert.equal(oversized.canonical.markdown, null);
  assert.equal(oversized.variants[0].markdown, null);
});

test("parseTrendingHtml and mergeTrendingPeriods merge multi-period discoveries", () => {
  const slugs = Array.from({ length: 10 }, (_, i) => `org/repo-${i}`);
  const daily = parseTrendingHtml(buildTrendingHtml("today", slugs), "daily");
  const weekly = parseTrendingHtml(buildTrendingHtml("this week", slugs), "weekly");
  const monthly = parseTrendingHtml(buildTrendingHtml("this month", slugs), "monthly");
  const merged = mergeTrendingPeriods({ daily, weekly, monthly });
  assert.equal(merged.length, 10);
  assert.equal(merged[0].rank_daily, 1);
});

test("updateMembershipHistory tracks baseline, stayed, new, reentered, and exited cleanly", () => {
  const ctx1 = createRunContext(new Date("2026-12-26T00:00:00.000Z"));
  const step1 = updateMembershipHistory(null, [{ slug: "a/one" }, { slug: "b/two" }], ctx1);
  assert.equal(step1.statusBySlug.get("a/one"), "baseline_present");

  const ctx2 = createRunContext(new Date("2026-12-26T06:00:00.000Z"));
  const step2 = updateMembershipHistory(step1.history, [{ slug: "a/one" }, { slug: "c/three" }], ctx2);
  assert.equal(step2.statusBySlug.get("a/one"), "stayed");
  assert.equal(step2.statusBySlug.get("c/three"), "new");
  assert.equal(step2.history.exited.length, 1);
  assert.equal(step2.history.exited[0].slug, "b/two");
  assert.equal(step2.history.events.length, 1);
});

test("runTrendingUpdate generates catalog, 5-locale summaries, readmes, and updates index markers with 0 paid calls", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "update-trending-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(join(tmp, "data"), { recursive: true });
  await writeFile(join(tmp, "index.html"), [
    "<!doctype html><html><body>",
    "<!-- GENERATED:TRENDING-NOSCRIPT:START -->",
    "<!-- GENERATED:TRENDING-NOSCRIPT:END -->",
    "<!-- GENERATED:TRENDING-JSONLD:START -->",
    "<!-- GENERATED:TRENDING-JSONLD:END -->",
    "<!-- GENERATED:TRENDING-DATE:START -->",
    "<!-- GENERATED:TRENDING-DATE:END -->",
    "</body></html>",
  ].join("\n"));

  const slugs = Array.from({ length: 10 }, (_, i) => `org/repo-${i}`);
  const anthropicCalls = [];
  const context = createRunContext(new Date("2026-12-26T01:00:00.000Z"));
  const result = await runTrendingUpdate({
    rootDir: tmp,
    fetchImpl: makeMockFetch({ slugs, anthropicCalls }),
    sleep: async () => {},
    token: "gh-test-token",
    env: {},
    context,
  });

  assert.equal(anthropicCalls.length, 0);
  assert.equal(result.repos.length, 10);

  const catalog = JSON.parse(await readFile(join(tmp, "data", "catalog.json"), "utf8"));
  assert.equal(catalog.repos.length, 10);
  for (const repo of catalog.repos) {
    assert.equal("detail" in repo, false);
    assert.equal("summary" in repo, false);
    assert.equal("summaries" in repo, false);
    assert.equal(repo.summary_status, "degraded");
  }

  for (const locale of ["en", "ko", "zh-CN", "es", "ja"]) {
    const summaryFile = JSON.parse(await readFile(join(tmp, "data", "summaries", `${locale}.json`), "utf8"));
    assert.equal(summaryFile.locale, locale);
    assert.equal(Object.keys(summaryFile.summaries).length, 10);
  }

  const readme0 = JSON.parse(await readFile(join(tmp, "data", "readmes", "org__repo-0.json"), "utf8"));
  assert.equal(readme0.slug, "org/repo-0");
  assert.match(readme0.canonical.markdown, /npm install acme/);

  const updatedHtml = await readFile(join(tmp, "index.html"), "utf8");
  assert.match(updatedHtml, /org \/ repo-0/);
  assert.match(updatedHtml, /2026-12-26 \(Asia\/Seoul\)/);
  assert.doesNotMatch(updatedHtml, /const REPOS =/);

  const latest = JSON.parse(await readFile(join(tmp, "data", "latest.json"), "utf8"));
  assert.equal(latest.count, 10);
  assert.equal("summary" in latest.repos[0], false);
  assert.equal("detail" in latest.repos[0], false);

  assert.ok(renderNoscriptList(catalog.repos).includes("noscript-list"));
  assert.ok(renderItemListJsonLd(catalog.repos).includes("ItemList"));
  assert.ok(updateIndexHtmlMarkers(updatedHtml, { repos: catalog.repos, statsDate: "2026-12-26" }).includes("2026-12-26"));
  assert.equal(typeof buildCatalogDocument, "function");
  assert.equal(typeof buildSummaryFiles, "function");
  assert.equal(typeof fetchRepositoryFacts, "function");
  assert.equal(typeof enrichTrendingRepositories, "function");
});
