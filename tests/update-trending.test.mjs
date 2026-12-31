import "./typesafe-stub.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { validateCatalogDocument } from "../scripts/build-pages-artifact.mjs";
import { createRunContext } from "../scripts/run-context.mjs";
import { buildLatestFromCatalog } from "../scripts/update-latest-feed.mjs";
import {
  ENRICHMENT_CACHE_TTL_DAYS,
  MAX_ENRICHMENT_CACHE_ENTRIES,
  MAX_EVER_SEEN_SLUGS,
  MAX_MEMBERSHIP_EXITED,
  buildCatalogDocument,
  buildReadmeCacheEntry,
  buildSummaryFiles,
  computeCatalogHealthFields,
  computeRepositoryHealth,
  enrichTrendingRepositories,
  extractInstallCommandFromUsage,
  fetchCanonicalReadme,
  fetchReadmeVariants,
  fetchRepositoryFacts,
  mergeTrendingPeriods,
  parseTrendingHtml,
  pruneEnrichmentCache,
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

function makeMockFetch({
  slugs,
  readmeMarkdown = "# Project\n\n```bash\nnpm install acme\n```",
  openAiCalls = [],
  onOpenAi = null,
} = {}) {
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
    if (u === "https://api.openai.com/v1/chat/completions") {
      openAiCalls.push({ url: u, init });
      if (typeof onOpenAi === "function") return onOpenAi(u, init);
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
  const openAiCalls = [];
  const context = createRunContext(new Date("2026-12-26T01:00:00.000Z"));
  const result = await runTrendingUpdate({
    rootDir: tmp,
    fetchImpl: makeMockFetch({ slugs, openAiCalls }),
    sleep: async () => {},
    token: "gh-test-token",
    env: {},
    context,
  });

  assert.equal(openAiCalls.length, 0);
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

  assert.equal(catalog.repos[0].license_spdx, "MIT");
  assert.equal(catalog.repos[0].has_license, true);
  assert.equal(catalog.repos[0].has_release, false);
  assert.equal(catalog.repos[0].latest_release_at, null);
  assert.equal(catalog.repos[0].install_command, "npm install acme");
  assert.equal(catalog.repos[0].snapshot_count, 1);
  assert.equal(catalog.repos[0].reentry_count, 0);
  assert.equal(Number.isInteger(catalog.repos[0].health_score), true);
  assert.ok(catalog.repos[0].health_score >= 0 && catalog.repos[0].health_score <= 100);
  assert.doesNotThrow(() => validateCatalogDocument(catalog));
  assert.equal(buildLatestFromCatalog(catalog).count, 10);
});

test("computeRepositoryHealth scores recency, release, license, actionability, retention, and edge cases deterministically", () => {
  const statsDate = "2026-12-26";
  // Max score: 35 (<=14d push) + 20 (<=90d release) + 15 (license) + 20 (!docs + install) + 10 (snapshots>=3) = 100
  assert.equal(computeRepositoryHealth({
    pushed_at: "2026-12-25",
    latest_release_at: "2026-12-01",
    has_release: true,
    has_license: true,
    is_docs_list: false,
    install_command: "npx my-cli",
    snapshot_count: 3,
    reentry_count: 0,
  }, statsDate), 100);

  // Docs/list with no install, no release, no license, stale push (>180d), snapshot_count 1 => 0 + 0 + 0 + 0 + 2 = 2
  assert.equal(computeRepositoryHealth({
    pushed_at: "2026-01-01",
    latest_release_at: null,
    has_release: false,
    has_license: false,
    is_docs_list: true,
    install_command: null,
    snapshot_count: 1,
    reentry_count: 0,
  }, statsDate), 2);

  // Tiers: 60d push (20) + >90d release (12) + no license (0) + docs with install (10) + reentry>=1 (10) = 52
  assert.equal(computeRepositoryHealth({
    pushed_at: "2026-11-01",
    latest_release_at: "2026-08-01",
    has_release: true,
    has_license: false,
    is_docs_list: true,
    install_command: "npm i awesome",
    snapshot_count: 1,
    reentry_count: 1,
  }, statsDate), 52);

  // Tiers: 180d push (10) + invalid release date (0) + license (15) + !docs without install (8) + snapshot_count 2 (6) = 39
  assert.equal(computeRepositoryHealth({
    pushed_at: "2026-07-05",
    latest_release_at: "2026-02-30",
    has_release: true,
    has_license: true,
    is_docs_list: false,
    install_command: null,
    snapshot_count: 2,
    reentry_count: 0,
  }, statsDate), 39);

  // Future UTC date relative to KST statsDate clamps age to 0 (<=14d => 35 pts), and invalid/null dates never produce NaN
  const clamped = computeRepositoryHealth({
    pushed_at: "2026-12-27",
    latest_release_at: "invalid",
    has_release: true,
    has_license: false,
    is_docs_list: false,
    install_command: null,
    snapshot_count: 1,
    reentry_count: 0,
  }, statsDate);
  assert.equal(clamped, 35 + 0 + 0 + 8 + 2);
});

test("computeCatalogHealthFields and extractInstallCommandFromUsage compute accurate fields and reject non-commands", () => {
  assert.equal(
    extractInstallCommandFromUsage("View `http://localhost:5000` or run `mlflow.openai.autolog()` or `uvx mlflow server`."),
    "uvx mlflow server",
  );
  assert.equal(extractInstallCommandFromUsage("Call `mlflow.openai.autolog()` at `http://localhost:5000`."), null);

  const membershipHistory = {
    snapshots: [{ snapshotId: "20261226010501-aaaaaaaaaaaaaaaa", slugs: ["Org/App"] }],
    events: [
      { snapshotId: "20261224010501-bbbbbbbbbbbbbbbb", slug: "org/app", status: "new" },
      { snapshotId: "20261225010501-cccccccccccccccc", slug: "org/app", status: "reentered" },
    ],
  };

  const fromReadme = computeCatalogHealthFields({
    repo: {
      slug: "Org/App",
      pushed_at: "2026-12-25",
      latest_release: "2026-12-20",
      license_spdx: "Apache-2.0",
      is_docs_list: false,
    },
    readmeMarkdown: "```sh\n$ cargo install org-app # CLI\n```",
    membershipHistory,
    statsDate: "2026-12-26",
    fallbackUsage: "Run `npx fallback-ignored`",
  });
  assert.deepEqual(fromReadme, {
    latest_release_at: "2026-12-20",
    has_release: true,
    license_spdx: "Apache-2.0",
    has_license: true,
    install_command: "cargo install org-app",
    snapshot_count: 3,
    reentry_count: 1,
    health_score: 100,
  });

  const noassertionFallback = computeCatalogHealthFields({
    repo: {
      slug: "Org/NoAssert",
      pushed_at: "2026-12-25",
      latest_release: null,
      license_spdx: "NOASSERTION",
      is_docs_list: false,
    },
    readmeMarkdown: "",
    membershipHistory: null,
    statsDate: "2026-12-26",
    fallbackUsage: "Install via `pip install noassert`",
  });
  assert.equal(noassertionFallback.license_spdx, "NOASSERTION");
  assert.equal(noassertionFallback.has_license, false);
  assert.equal(noassertionFallback.has_release, false);
  assert.equal(noassertionFallback.install_command, "pip install noassert");
  assert.equal(noassertionFallback.snapshot_count, 1);
  assert.equal(noassertionFallback.reentry_count, 0);
  assert.equal(noassertionFallback.health_score, 35 + 0 + 0 + 20 + 2);
});

test("runTrendingUpdate evicts polluted enrichment-cache entries on degraded fallback while retaining valid ones", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "update-trending-prune-"));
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

  const makeLocaleBundle = consText => Object.fromEntries(["en", "ko", "zh-CN", "es", "ja"].map(locale => [
    locale,
    {
      goal: `Goal (${locale})`,
      usage: `npm install acme (${locale})`,
      pros: `Pros (${locale})`,
      cons: locale === "en" ? consText : `May need setup (${locale})`,
      fit: `May suit devs (${locale})`,
    },
  ]));

  const slugs = Array.from({ length: 10 }, (_, i) => `org/repo-${i}`);
  const readmeSha = createHash("sha256").update("# Project\n\n```bash\nnpm install acme\n```", "utf8").digest("hex");
  await writeFile(join(tmp, "data", "enrichment-cache.json"), JSON.stringify({
    "org/repo-0": {
      readme_content_sha256: readmeSha,
      model: "gpt-4.1-mini",
      generated_at: "2026-12-25T00:00:00.000Z",
      summaries: makeLocaleBundle("Check out the README for more info."),
    },
    "org/repo-1": {
      readme_content_sha256: readmeSha,
      model: "gpt-4.1-mini",
      generated_at: "2026-12-25T00:00:00.000Z",
      summaries: makeLocaleBundle("May require Node 22+."),
    },
  }));

  await runTrendingUpdate({
    rootDir: tmp,
    fetchImpl: makeMockFetch({ slugs }),
    sleep: async () => {},
    token: "gh-test-token",
    env: {},
    context: createRunContext(new Date("2026-12-26T01:00:00.000Z")),
  });

  const nextCache = JSON.parse(await readFile(join(tmp, "data", "enrichment-cache.json"), "utf8"));
  const catalog = JSON.parse(await readFile(join(tmp, "data", "catalog.json"), "utf8"));
  assert.equal("org/repo-0" in nextCache, false);
  assert.equal("org/repo-1" in nextCache, true);
  assert.equal(catalog.repos[0].summary_status, "degraded");
  assert.equal(catalog.repos[1].summary_status, "retained");
});

test("updateIndexHtmlMarkers preserves Blueprint Workbench DOM, CSP, assets, and marker uniqueness on repo index.html", async () => {
  const realHtml = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const realCatalog = JSON.parse(await readFile(new URL("../data/catalog.json", import.meta.url), "utf8"));
  const injected = updateIndexHtmlMarkers(realHtml, { repos: realCatalog.repos, statsDate: "2026-12-31" });

  assert.match(injected, /<meta http-equiv="Content-Security-Policy"/);
  assert.match(injected, /<script src="src\/theme-init\.js"><\/script>/);
  assert.match(injected, /<link rel="stylesheet" href="styles\.css">/);
  assert.match(injected, /<script type="module" src="src\/app\.bundle\.js"><\/script>/);
  for (const id of ["workbenchShell", "cmdHeader", "lensSeg", "listPane", "inspectorPane", "compareBadgeBtn"]) {
    assert.match(injected, new RegExp(`id="${id}"`), `injected index.html must retain #${id}`);
  }
  for (const marker of ["TRENDING-NOSCRIPT", "TRENDING-JSONLD", "TRENDING-DATE"]) {
    assert.equal(injected.split(`<!-- GENERATED:${marker}:START -->`).length - 1, 1);
    assert.equal(injected.split(`<!-- GENERATED:${marker}:END -->`).length - 1, 1);
  }
  assert.match(injected, /2026-12-31 \(Asia\/Seoul\)/);
  assert.ok(injected.includes(`"numberOfItems":${realCatalog.repos.length}`));
  assert.ok(injected.includes(realCatalog.repos[0].slug));
  const stripped = injected.replace(/<!-- GENERATED:TRENDING-(?:NOSCRIPT|JSONLD|DATE):(?:START|END) -->/g, "");
  assert.doesNotMatch(stripped, /<!--|-->/);
});

test("runTrendingUpdate prunes orphan data/readmes/*.json only when !check and ignores ENOENT", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "update-trending-readmes-"));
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
  const context = createRunContext(new Date("2026-12-26T01:00:00.000Z"));

  // ENOENT when data/readmes does not exist under check=true
  const checkNoDir = await runTrendingUpdate({
    check: true,
    rootDir: tmp,
    fetchImpl: makeMockFetch({ slugs }),
    sleep: async () => {},
    token: "gh-test-token",
    env: {},
    context,
  });
  assert.equal(checkNoDir.prunedReadmes, 0);

  // Create orphan READMEs and verify check=true leaves disk untouched
  const readmesDir = join(tmp, "data", "readmes");
  await mkdir(readmesDir, { recursive: true });
  await writeFile(join(readmesDir, "stale__orphan-one.json"), "{}");
  await writeFile(join(readmesDir, "stale__orphan-two.json"), "{}");
  await writeFile(join(readmesDir, "notes.txt"), "keep-non-json");

  const checkWithOrphans = await runTrendingUpdate({
    check: true,
    rootDir: tmp,
    fetchImpl: makeMockFetch({ slugs }),
    sleep: async () => {},
    token: "gh-test-token",
    env: {},
    context,
  });
  assert.equal(checkWithOrphans.prunedReadmes, 0);
  const beforePruneFiles = await readdir(readmesDir);
  assert.equal(beforePruneFiles.includes("stale__orphan-one.json"), true);
  assert.equal(beforePruneFiles.includes("stale__orphan-two.json"), true);

  // check=false deletes orphan .json files and keeps active repo files
  const liveRun = await runTrendingUpdate({
    check: false,
    rootDir: tmp,
    fetchImpl: makeMockFetch({ slugs }),
    sleep: async () => {},
    token: "gh-test-token",
    env: {},
    context,
  });
  assert.equal(liveRun.prunedReadmes, 2);
  const afterPruneFiles = await readdir(readmesDir);
  assert.equal(afterPruneFiles.includes("stale__orphan-one.json"), false);
  assert.equal(afterPruneFiles.includes("stale__orphan-two.json"), false);
  assert.equal(afterPruneFiles.includes("notes.txt"), true);
  assert.equal(afterPruneFiles.filter(f => f.endsWith(".json")).length, 10);
});

test("pruneEnrichmentCache and updateMembershipHistory enforce TTL and size bounds", () => {
  const observedAtUtc = "2026-12-31T00:00:00.000Z";
  const validSummaries = Object.fromEntries(["en", "ko", "zh-CN", "es", "ja"].map(locale => [
    locale,
    {
      goal: `Goal (${locale})`,
      usage: `npm install demo (${locale})`,
      pros: `Fast (${locale})`,
      cons: `May need Node 22 (${locale})`,
      fit: `May suit CLI users (${locale})`,
    },
  ]));

  const cache = {
    "active/old": {
      readme_content_sha256: "a".repeat(64),
      model: "gpt-4.1-mini",
      generated_at: "2026-10-01T00:00:00.000Z",
      summaries: validSummaries,
    },
    "inactive/expired": {
      readme_content_sha256: "b".repeat(64),
      model: "gpt-4.1-mini",
      generated_at: new Date(Date.parse(observedAtUtc) - (ENRICHMENT_CACHE_TTL_DAYS + 1) * 86_400_000).toISOString(),
      summaries: validSummaries,
    },
    "inactive/invalid-date": {
      readme_content_sha256: "c".repeat(64),
      model: "gpt-4.1-mini",
      generated_at: "not-a-date",
      summaries: validSummaries,
    },
    "inactive/invalid-summary": {
      readme_content_sha256: "d".repeat(64),
      model: "gpt-4.1-mini",
      generated_at: "2026-12-30T00:00:00.000Z",
      summaries: { en: { goal: "only en" } },
    },
  };
  for (let i = 0; i < 270; i += 1) {
    cache[`inactive/repo-${String(i).padStart(3, "0")}`] = {
      readme_content_sha256: "e".repeat(64),
      model: "gpt-4.1-mini",
      generated_at: new Date(Date.parse("2026-12-10T00:00:00.000Z") + i * 60_000).toISOString(),
      summaries: validSummaries,
    };
  }

  const pruned = pruneEnrichmentCache(cache, new Set(["active/old"]), observedAtUtc);
  assert.equal("active/old" in pruned, true);
  assert.equal("inactive/expired" in pruned, false);
  assert.equal("inactive/invalid-date" in pruned, false);
  assert.equal("inactive/invalid-summary" in pruned, false);
  assert.equal(Object.keys(pruned).length, MAX_ENRICHMENT_CACHE_ENTRIES);
  assert.equal("inactive/repo-000" in pruned, false);
  assert.equal("inactive/repo-269" in pruned, true);

  const manyExited = Array.from({ length: 70 }, (_, i) => ({
    slug: `old/exited-${String(i).padStart(2, "0")}`,
    lastSeenAt: "2026-12-01T00:00:00.000Z",
    exitedAt: new Date(Date.parse("2026-12-02T00:00:00.000Z") + i * 3600_000).toISOString(),
  }));
  const manyEverSeen = Array.from({ length: 1200 }, (_, i) => `hist/repo-${String(i).padStart(4, "0")}`);
  const history = {
    version: 1,
    baselineAt: "2026-12-01T00:00:00.000Z",
    snapshots: [{ snapshotId: "s1", generatedAt: "2026-12-30T00:00:00.000Z", statsDate: "2026-12-30", slugs: ["stay/one", "drop/two"] }],
    exited: manyExited,
    events: [{ snapshotId: "s1", generatedAt: "2026-12-30T00:00:00.000Z", statsDate: "2026-12-30", ordinal: 0, slug: "stay/one", displaySlug: "stay/one", status: "new" }],
    everSeenSlugs: manyEverSeen,
  };
  const updated = updateMembershipHistory(history, [{ slug: "stay/one" }, { slug: "new/three" }], createRunContext(new Date(observedAtUtc)));
  assert.equal(updated.history.exited.length, MAX_MEMBERSHIP_EXITED);
  assert.equal(updated.history.exited[0].slug, "drop/two");
  assert.equal(updated.history.exited.some(item => item.slug === "old/exited-00"), false);
  assert.equal(updated.history.everSeenSlugs.length, MAX_EVER_SEEN_SLUGS);
  assert.equal(updated.history.everSeenSlugs.includes("stay/one"), true);
  assert.equal(updated.history.everSeenSlugs.includes("new/three"), true);
  assert.equal(updated.history.everSeenSlugs.includes("drop/two"), true);
});

test("runTrendingUpdate shares circuitBreaker across concurrent workers and succeeds E2E against a local mock OpenAI HTTP server", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "update-trending-e2e-"));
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
  const context = createRunContext(new Date("2026-12-31T01:00:00.000Z"));

  // 1) Shared circuit breaker on 429 insufficient_quota stops remaining workers without retry sleeps
  const quotaCalls = [];
  const sleeps = [];
  const quotaResult = await runTrendingUpdate({
    rootDir: tmp,
    fetchImpl: makeMockFetch({
      slugs,
      openAiCalls: quotaCalls,
      onOpenAi: async () => new Response(JSON.stringify({ error: { code: "insufficient_quota" } }), { status: 429 }),
    }),
    sleep: async ms => { sleeps.push(ms); },
    token: "gh-test-token",
    env: { OPENAI_API_KEY: "test-only-dummy-key-000" },
    context,
  });
  assert.equal(sleeps.length, 0);
  assert.ok(quotaCalls.length >= 1 && quotaCalls.length <= 4, `expected <= 4 in-flight OpenAI calls, got ${quotaCalls.length}`);
  assert.equal(quotaResult.summaryCounts.degraded, 10);

  // 2) E2E dry-run against real local http.createServer mock OpenAI endpoint
  const serverRequests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const parsedBody = JSON.parse(bodyText);
      serverRequests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        model: parsedBody.model,
        responseFormat: parsedBody.response_format,
      });
      const bundle = Object.fromEntries(["en", "ko", "zh-CN", "es", "ja"].map(locale => [
        locale,
        {
          goal: `CLI automation utility (${locale})`,
          usage: `npm install acme (${locale})`,
          pros: `Lightweight setup (${locale})`,
          cons: `May require Node 22 (${locale})`,
          fit: `May suit CLI developers (${locale})`,
        },
      ]));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(bundle) }, finish_reason: "stop" }],
      }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();

  const e2eResult = await runTrendingUpdate({
    rootDir: tmp,
    fetchImpl: makeMockFetch({
      slugs,
      onOpenAi: async (_url, init) => globalThis.fetch(`http://127.0.0.1:${port}/v1/chat/completions`, init),
    }),
    sleep: async () => {},
    token: "gh-test-token",
    env: { OPENAI_API_KEY: "test-only-dummy-key-000", ENRICHMENT_MODEL: "gpt-4.1-mini" },
    context,
  });

  assert.equal(serverRequests.length, 10);
  assert.equal(serverRequests[0].method, "POST");
  assert.equal(serverRequests[0].url, "/v1/chat/completions");
  assert.equal(serverRequests[0].authorization, "Bearer test-only-dummy-key-000");
  assert.equal(serverRequests[0].model, "gpt-4.1-mini");
  assert.deepEqual(serverRequests[0].responseFormat, { type: "json_object" });
  assert.equal(e2eResult.summaryCounts.verified, 10);

  const catalog = JSON.parse(await readFile(join(tmp, "data", "catalog.json"), "utf8"));
  assert.equal(catalog.repos.every(repo => repo.summary_status === "verified"), true);
  const cache = JSON.parse(await readFile(join(tmp, "data", "enrichment-cache.json"), "utf8"));
  assert.equal(Object.keys(cache).length, 10);
  assert.equal(cache["org/repo-0"].model, "gpt-4.1-mini");
  const enSummaries = JSON.parse(await readFile(join(tmp, "data", "summaries", "en.json"), "utf8"));
  assert.equal(enSummaries.summaries["org/repo-0"].goal, "CLI automation utility (en)");
});
