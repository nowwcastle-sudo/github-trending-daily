import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as RepoFilters from "../src/filters.js";

function canonicalRepo(overrides = {}) {
  return {
    slug: "owner/project",
    name: "owner / project",
    desc: "A repository",
    lang: "Python",
    topics: [],
    summary: { goal: "A goal", fit: "A fit" },
    tag_rule_version: 2,
    field_tags: ["unclassified"],
    form_tags: [],
    membership_status: "stayed",
    rank_daily: 1,
    rank_weekly: 1,
    rank_monthly: 1,
    stars_daily: 0,
    stars_weekly: 0,
    stars_monthly: 0,
    ...overrides,
  };
}

test("public tag definitions expose every canonical id in definition order", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(RepoFilters.fields)), [
    { id: "ai-ml", label: "AI·머신러닝" },
    { id: "web-app", label: "웹·앱 개발" },
    { id: "dev-tools", label: "개발 도구" },
    { id: "data", label: "데이터·DB" },
    { id: "devops", label: "DevOps·인프라" },
    { id: "security", label: "보안·프라이버시" },
    { id: "productivity", label: "앱·생산성" },
    { id: "systems", label: "시스템·하드웨어" },
    { id: "learning", label: "학습·자료" },
    { id: "unclassified", label: "미분류" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(RepoFilters.forms)), [
    { id: "agent", label: "Agent" },
    { id: "mcp", label: "MCP" },
    { id: "plugin-skill", label: "Plugin·Skill" },
    { id: "ide", label: "IDE·코딩 도구" },
    { id: "library", label: "Library·SDK" },
    { id: "framework", label: "Framework" },
    { id: "cli", label: "CLI·Automation" },
  ]);
});

test("classification accepts only canonical field and form facts", () => {
  const result = RepoFilters.classifyRepo(canonicalRepo({
    field_tags: ["ai-ml", "dev-tools", "security"],
    form_tags: ["agent", "mcp"],
  }));

  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    fields: ["ai-ml", "dev-tools", "security"],
    forms: ["agent", "mcp"],
  });
});

test("classification rejects missing, unknown, duplicate, unordered, and mismatched canonical facts", () => {
  const invalid = [
    canonicalRepo({ tag_rule_version: 3 }),
    canonicalRepo({ tag_rule_version: "1" }),
    canonicalRepo({ field_tags: undefined }),
    canonicalRepo({ field_tags: [] }),
    canonicalRepo({ field_tags: ["unknown"] }),
    canonicalRepo({ field_tags: ["security", "security"] }),
    canonicalRepo({ field_tags: ["security", "dev-tools"] }),
    canonicalRepo({ field_tags: ["unclassified", "security"] }),
    canonicalRepo({ form_tags: undefined }),
    canonicalRepo({ form_tags: ["unknown"] }),
    canonicalRepo({ form_tags: ["mcp", "mcp"] }),
    canonicalRepo({ form_tags: ["mcp", "agent"] }),
  ];

  for (const repository of invalid) {
    assert.throws(() => RepoFilters.classifyRepo(repository), /invalid repository classification/);
  }
});

test("classification and AI filtering never infer from repository or LLM prose", () => {
  const ordinary = canonicalRepo({ field_tags: ["productivity"], form_tags: ["library"] });
  const aiLooking = canonicalRepo({
    ...ordinary,
    slug: "ai-agent/gpt-codex",
    name: "AI MCP agent",
    desc: "Claude GPT machine learning framework",
    topics: ["ai", "llm", "agentic"],
    summary: { goal: "Artificial intelligence", fit: "RAG and neural inference" },
  });

  assert.equal(JSON.stringify(RepoFilters.classifyRepo(ordinary)), JSON.stringify(RepoFilters.classifyRepo(aiLooking)));
  assert.equal(RepoFilters.matchesRepo(ordinary, { excludeAi: true }), true);
  assert.equal(RepoFilters.matchesRepo(aiLooking, { excludeAi: true }), true);
  assert.equal(RepoFilters.matchesRepo(aiLooking, { fields: ["ai-ml"] }), false);
  assert.equal(RepoFilters.matchesRepo(ordinary, { q: "claude" }), false);
  assert.equal(RepoFilters.matchesRepo(aiLooking, { q: "claude" }), true);
  assert.equal(RepoFilters.matchesRepo(ordinary, { q: "neural" }, { goal: "Neural search", fit: "Docs" }), true);
});

test("multi-select filters use OR within a group and AND between groups", () => {
  const repos = [
    canonicalRepo({ slug: "a/one", lang: "Python", field_tags: ["ai-ml"], form_tags: ["mcp"] }),
    canonicalRepo({ slug: "b/two", lang: "Python", field_tags: ["security"], form_tags: ["cli"] }),
    canonicalRepo({ slug: "c/three", lang: "TypeScript", field_tags: ["web-app"], form_tags: ["framework"] }),
  ];

  const state = { q: "", lang: "Python", fields: ["ai-ml", "security"], forms: ["mcp"] };
  assert.deepEqual(repos.filter(repo => RepoFilters.matchesRepo(repo, state)).map(repo => repo.slug), ["a/one"]);
  assert.deepEqual(
    repos.filter(repo => RepoFilters.matchesRepo(repo, { ...state, forms: [] })).map(repo => repo.slug),
    ["a/one", "b/two"],
  );
});

test("AI exclusion overrides positive filters and blocks agent/mcp form tags", () => {
  const aiRepo = canonicalRepo({ slug: "a/one", field_tags: ["ai-ml"] });
  const mcpOnlyRepo = canonicalRepo({ slug: "yushui2022/Moltskin-Browser", field_tags: ["security", "productivity"], form_tags: ["mcp"] });
  const agentOnlyRepo = canonicalRepo({ slug: "thisnick/agent-wechat", field_tags: ["productivity"], form_tags: ["agent"] });
  const regularRepo = canonicalRepo({ slug: "b/two", field_tags: ["productivity"] });

  assert.equal(RepoFilters.matchesRepo(aiRepo, { fields: [], forms: [], excludeAi: true }), false);
  assert.equal(RepoFilters.matchesRepo(mcpOnlyRepo, { fields: ["security"], forms: [], excludeAi: true }), false);
  assert.equal(RepoFilters.matchesRepo(agentOnlyRepo, { fields: ["productivity"], forms: [], excludeAi: true }), false);
  assert.equal(RepoFilters.matchesRepo(regularRepo, { fields: [], forms: [], excludeAi: true }), true);
});

test("static regression fixtures verify excludeAi filters all True-AI repos and preserves all Non-AI repos", () => {
  const trueAiCatalogRepos = [
    canonicalRepo({ slug: "yushui2022/Moltskin-Browser", field_tags: ["ai-ml", "security", "productivity"], form_tags: ["mcp"] }),
    canonicalRepo({ slug: "Leonxlnx/cinetic", field_tags: ["ai-ml", "dev-tools"], form_tags: ["plugin-skill"] }),
    canonicalRepo({ slug: "VoltAgent/awesome-design-md", field_tags: ["ai-ml", "web-app", "dev-tools", "learning"], form_tags: [] }),
    canonicalRepo({ slug: "cursor/plugins", field_tags: ["ai-ml", "dev-tools"], form_tags: ["plugin-skill"] }),
    canonicalRepo({ slug: "mattpocock/skills", field_tags: ["ai-ml", "dev-tools"], form_tags: ["plugin-skill", "cli"] }),
    canonicalRepo({ slug: "mksglu/context-mode", field_tags: ["ai-ml", "dev-tools"], form_tags: ["mcp", "plugin-skill"] }),
    canonicalRepo({ slug: "BitterSecurity/Decepticon", field_tags: ["ai-ml", "security"], form_tags: ["agent", "cli"] }),
    canonicalRepo({ slug: "infiniflow/ragflow", field_tags: ["ai-ml", "data"], form_tags: ["agent"] }),
    canonicalRepo({ slug: "togg53192-cmd/jailbreaks", field_tags: ["ai-ml", "security", "learning"], form_tags: [] }),
    canonicalRepo({ slug: "alibaba/open-code-review", field_tags: ["ai-ml", "dev-tools"], form_tags: ["cli"] }),
    canonicalRepo({ slug: "pydantic/monty", field_tags: ["ai-ml", "dev-tools", "security"], form_tags: ["library"] }),
    canonicalRepo({ slug: "berriai/litellm", field_tags: ["ai-ml", "dev-tools"], form_tags: ["library"] }),
    canonicalRepo({ slug: "0x4m4/hexstrike-ai", field_tags: ["ai-ml", "security"], form_tags: ["agent", "mcp"] }),
  ];

  const nonAiCatalogRepos = [
    canonicalRepo({
      slug: "physicsdolphin/nv-uefi-unlocker",
      desc: "UEFI pre-driver NVIDIA GPU unlocker",
      field_tags: ["systems"],
      form_tags: ["cli"],
    }),
    canonicalRepo({
      slug: "Gamer92000/echo-dot-assist",
      desc: "Turn Amazon Echos into local Home Assistant voice satellites",
      field_tags: ["security", "systems"],
      form_tags: [],
    }),
    canonicalRepo({
      slug: "armanlife/arman-vpn-client",
      desc: "Unofficial free VPN client",
      field_tags: ["security"],
      form_tags: ["cli"],
    }),
    canonicalRepo({
      slug: "ray-lea/argus",
      desc: "Fast, modern Windows task manager built in Rust",
      field_tags: ["productivity", "systems"],
      form_tags: [],
    }),
    canonicalRepo({
      slug: "anomalyco/rune",
      desc: "Native, GPU-rendered Rust UI framework; headless mode lets an agent render to PNG",
      field_tags: ["web-app"],
      form_tags: ["framework"],
    }),
    canonicalRepo({
      slug: "jakubantalik/transitions.dev",
      desc: "Interactive collection of reusable CSS transitions",
      field_tags: ["web-app"],
      form_tags: ["library"],
    }),
  ];

  for (const repo of trueAiCatalogRepos) {
    assert.equal(RepoFilters.matchesRepo(repo, { excludeAi: true }), false, `${repo.slug} must be excluded by excludeAi`);
  }
  for (const repo of nonAiCatalogRepos) {
    assert.equal(RepoFilters.matchesRepo(repo, { excludeAi: true }), true, `${repo.slug} must remain visible under excludeAi`);
  }
});

test("Exclude Docs/Lists detects awesome lists, pure learning repos, and explicit is_docs_list while preserving tools", () => {
  const awesomeList = canonicalRepo({ slug: "owner/awesome-prompts", desc: "Awesome list of prompts", field_tags: ["productivity"], form_tags: [] });
  const pureLearning = canonicalRepo({ slug: "owner/roadmap", field_tags: ["learning"], form_tags: [] });
  const flaggedDocs = canonicalRepo({ slug: "owner/guide", is_docs_list: true, field_tags: ["dev-tools"], form_tags: ["cli"] });
  const awesomeCliTool = canonicalRepo({ slug: "owner/awesome-cli", desc: "An awesome CLI tool", topics: ["awesome"], field_tags: ["dev-tools"], form_tags: ["cli"] });
  const regularLib = canonicalRepo({ slug: "owner/sdk", field_tags: ["web-app"], form_tags: ["library"] });

  assert.equal(RepoFilters.isDocsOrList(awesomeList), true);
  assert.equal(RepoFilters.isDocsOrList(pureLearning), true);
  assert.equal(RepoFilters.isDocsOrList(flaggedDocs), true);
  assert.equal(RepoFilters.isDocsOrList(awesomeCliTool), false);
  assert.equal(RepoFilters.isDocsOrList(regularLib), false);

  const visible = [awesomeList, pureLearning, flaggedDocs, awesomeCliTool, regularLib]
    .filter(repo => RepoFilters.matchesRepo(repo, { excludeDocs: true }))
    .map(repo => repo.slug);
  assert.deepEqual(visible, ["owner/awesome-cli", "owner/sdk"]);
});

test("activityHealth classifies pushed_at into active, recent, and stale tiers", () => {
  assert.deepEqual(RepoFilters.activityHealth("2026-12-25", "2026-12-26"), { tier: "active", labelKey: "health.active", days: 1 });
  assert.deepEqual(RepoFilters.activityHealth("2026-12-12", "2026-12-26"), { tier: "active", labelKey: "health.active", days: 14 });
  assert.deepEqual(RepoFilters.activityHealth("2026-12-11", "2026-12-26"), { tier: "recent", labelKey: "health.recent", days: 15 });
  assert.deepEqual(RepoFilters.activityHealth("2026-10-27", "2026-12-26"), { tier: "recent", labelKey: "health.recent", days: 60 });
  assert.deepEqual(RepoFilters.activityHealth("2026-10-26", "2026-12-26"), { tier: "stale", labelKey: "health.stale", days: 61 });
  assert.deepEqual(RepoFilters.activityHealth(null, "2026-12-26"), { tier: "stale", labelKey: "health.stale", days: null });
});

test("URL state round-trips known values including excludeDocs and drops unknown or oversized input", () => {
  const parsed = RepoFilters.parseState(
    "?period=weekly&view=favorites&membership=new&lang=Python&field=security,ai-ml,bad&tag=mcp,cli&exclude=ai,docs&q=agent",
    ["Python", "Rust"],
  );

  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), {
    period: "weekly",
    sort: "trending",
    favOnly: true,
    q: "agent",
    lang: "Python",
    fields: ["security", "ai-ml"],
    forms: ["mcp", "cli"],
    excludeAi: true,
    excludeDocs: true,
    newOnly: true,
  });
  assert.equal(
    RepoFilters.serializeState(parsed),
    "?period=weekly&view=favorites&membership=new&lang=Python&field=security%2Cai-ml&tag=mcp%2Ccli&exclude=ai%2Cdocs&q=agent",
  );
  assert.equal(RepoFilters.parseState("?exclude=docs").excludeDocs, true);
  assert.equal(RepoFilters.parseState("?exclude=docs").excludeAi, false);
  assert.equal(RepoFilters.serializeState({ excludeDocs: true }), "?exclude=docs");
  assert.deepEqual(
    JSON.parse(JSON.stringify(RepoFilters.parseState(`?period=yearly&lang=Ruby&membership=${"x".repeat(300)}&q=${"x".repeat(300)}`, ["Python"]))),
    { period: "all", sort: "trending", favOnly: false, q: "", lang: "", fields: [], forms: [], excludeAi: false, excludeDocs: false, newOnly: false },
  );
});

test("new-only state accepts and serializes only exact membership new", () => {
  assert.equal(RepoFilters.defaultState().newOnly, false);
  assert.equal(RepoFilters.parseState("?membership=new").newOnly, true);
  for (const value of ["baseline_present", "reentered", "stayed", "NEW", "new ", "", "x".repeat(300)]) {
    assert.equal(RepoFilters.parseState(`?membership=${encodeURIComponent(value)}`).newOnly, false);
  }
  for (const query of ["?membership=new&membership=stayed", "?membership=new&membership=new", "?membership=&membership=new"]) {
    assert.equal(RepoFilters.parseState(query).newOnly, false);
  }
  assert.equal(RepoFilters.serializeState({ newOnly: true }), "?membership=new");
  assert.equal(RepoFilters.serializeState({ newOnly: false }), "");
  assert.equal(RepoFilters.serializeState({ newOnly: "true" }), "");
});

test("the moved filter controls do not change the serialized URL state", () => {
  const cases = [
    ["?period=weekly&lang=Rust&exclude=ai&membership=new", "?period=weekly&membership=new&lang=Rust&exclude=ai"],
    ["?exclude=ai", "?exclude=ai"],
    ["?exclude=docs", "?exclude=docs"],
    ["?exclude=docs,ai", "?exclude=ai%2Cdocs"],
    ["?membership=new", "?membership=new"],
    ["?period=daily", "?period=daily"],
    ["", ""],
  ];
  for (const [input, expected] of cases) {
    assert.equal(RepoFilters.serializeState(RepoFilters.parseState(input, ["Rust"])), expected, `${input} must round trip unchanged`);
  }
});

test("new-only filtering includes only exact new membership", () => {
  const repositories = ["new", "reentered", "stayed", "baseline_present", "unknown", undefined]
    .map((membership_status, index) => canonicalRepo({ slug: `owner/repo-${index}`, membership_status }));

  assert.deepEqual(
    repositories.filter(repository => RepoFilters.matchesRepo(repository, { newOnly: true })).map(repository => repository.membership_status),
    ["new"],
  );
});

test("period membership requires a positive rank and a nonnegative finite gain", () => {
  const repositories = [
    canonicalRepo({ slug: "owner/daily-only", rank_weekly: null, stars_weekly: null, rank_monthly: null, stars_monthly: null }),
    canonicalRepo({ slug: "owner/daily-weekly", rank_daily: 2, stars_daily: 5, rank_weekly: 2, stars_weekly: 0, rank_monthly: null, stars_monthly: null }),
    canonicalRepo({ slug: "owner/weekly-monthly", rank_daily: null, stars_daily: null, rank_monthly: 2, stars_monthly: 0 }),
    canonicalRepo({ slug: "owner/monthly-only", rank_daily: null, stars_daily: null, rank_weekly: null, stars_weekly: null, stars_monthly: 9 }),
    canonicalRepo({ slug: "owner/zero-rank", rank_daily: 0, stars_daily: 10, rank_weekly: null, stars_weekly: null, rank_monthly: null, stars_monthly: null }),
    canonicalRepo({ slug: "owner/negative-gain", rank_daily: 3, stars_daily: -1, rank_weekly: null, stars_weekly: null, rank_monthly: null, stars_monthly: null }),
  ];
  const slugsFor = period => repositories
    .filter(repository => RepoFilters.matchesRepo(repository, { period }))
    .map(repository => repository.slug);

  assert.deepEqual(slugsFor("all"), [
    "owner/daily-only", "owner/daily-weekly", "owner/weekly-monthly", "owner/monthly-only",
  ]);
  assert.deepEqual(slugsFor("daily"), ["owner/daily-only", "owner/daily-weekly"]);
  assert.deepEqual(slugsFor("weekly"), ["owner/daily-weekly", "owner/weekly-monthly"]);
  assert.deepEqual(slugsFor("monthly"), ["owner/weekly-monthly", "owner/monthly-only"]);
});

test("catalog snapshot exposes the exact daily weekly and monthly memberships", async () => {
  const catalog = JSON.parse(await readFile(new URL("../data/catalog.json", import.meta.url), "utf8"));
  const repositories = catalog.repos;

  assert.ok(repositories.length >= 10 && repositories.length <= 75);
  const rankKey = { daily: "rank_daily", weekly: "rank_weekly", monthly: "rank_monthly" };
  const expected = ["all", "daily", "weekly", "monthly"].map(period => (
    period === "all"
      ? repositories.length
      : repositories.filter(repository => repository[rankKey[period]] !== null && repository[rankKey[period]] !== undefined).length
  ));
  assert.deepEqual(
    ["all", "daily", "weekly", "monthly"].map(period => repositories.filter(repository => RepoFilters.matchesRepo(repository, { period })).length),
    expected,
  );
  assert.ok(repositories.every(repository => ["daily", "weekly", "monthly"].some(period => (
    repository[rankKey[period]] !== null && repository[rankKey[period]] !== undefined
  ))), "every repository must hold at least one period membership");
  assert.ok(expected.slice(1).every(count => count > 0), "each period must have members");
});

test("URL sorting is whitelisted, omits the default, and rejects gain for all periods", () => {
  assert.equal(RepoFilters.parseState("?period=weekly&sort=gain").sort, "gain");
  assert.equal(RepoFilters.serializeState({ period: "weekly", sort: "gain" }), "?period=weekly&sort=gain");
  assert.equal(RepoFilters.serializeState({ period: "weekly", sort: "trending" }), "?period=weekly");
  assert.equal(RepoFilters.parseState("?sort=stars").sort, "stars");
  assert.equal(RepoFilters.parseState("?sort=unknown").sort, "trending");
  assert.equal(RepoFilters.parseState("?period=all&sort=gain").sort, "trending");
  assert.equal(RepoFilters.serializeState({ period: "all", sort: "gain" }), "");
});

test("Trending uses period rank while All preserves source order", () => {
  const repos = [
    { slug: "owner/first", rank_daily: 3, stars: 10, pushed_at: "2026-08-20", latest_release: null },
    { slug: "owner/second", rank_daily: 1, stars: 30, pushed_at: null, latest_release: "2026-08-21" },
    { slug: "owner/third", rank_daily: 2, stars: 30, pushed_at: "2026-08-25", latest_release: "invalid" },
    { slug: "owner/fourth", rank_daily: null, stars: null, pushed_at: "invalid", latest_release: "2026-08-24" },
  ];

  assert.deepEqual(RepoFilters.sortRepos(repos, "trending", "all").map(repo => repo.slug), [
    "owner/first", "owner/second", "owner/third", "owner/fourth",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "trending", "daily").map(repo => repo.slug), [
    "owner/second", "owner/third", "owner/first", "owner/fourth",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "stars", "daily").map(repo => repo.slug), [
    "owner/second", "owner/third", "owner/first", "owner/fourth",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "pushed", "daily").map(repo => repo.slug), [
    "owner/third", "owner/first", "owner/second", "owner/fourth",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "release", "daily").map(repo => repo.slug), [
    "owner/fourth", "owner/second", "owner/first", "owner/third",
  ]);
  assert.equal(repos[0].slug, "owner/first");
});

test("gain sorting follows the selected period and is unavailable for all periods", () => {
  const repos = [
    { slug: "owner/first", stars_daily: 5, stars_weekly: 50, stars_monthly: null },
    { slug: "owner/second", stars_daily: 20, stars_weekly: 10, stars_monthly: 100 },
    { slug: "owner/third", stars_daily: null, stars_weekly: 50, stars_monthly: 30 },
  ];

  assert.deepEqual(RepoFilters.sortRepos(repos, "gain", "daily").map(repo => repo.slug), [
    "owner/second", "owner/first", "owner/third",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "gain", "weekly").map(repo => repo.slug), [
    "owner/first", "owner/third", "owner/second",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "gain", "monthly").map(repo => repo.slug), [
    "owner/second", "owner/third", "owner/first",
  ]);
  assert.deepEqual(RepoFilters.sortRepos(repos, "gain", "all").map(repo => repo.slug), [
    "owner/first", "owner/second", "owner/third",
  ]);
});

test("multiSignalHealth aggregates activity tier, score, release tag/date, license, and docs classification", () => {
  const active = canonicalRepo({
    pushed_at: "2026-12-25",
    health_score: 92,
    release_tag: " v2.1.0 ",
    latest_release: "2026-12-20",
    license_spdx: "Apache-2.0",
    has_license: true,
    form_tags: ["cli"],
  });
  assert.deepEqual(RepoFilters.multiSignalHealth(active, "2026-12-26"), {
    tier: "active",
    score: 92,
    releaseText: "v2.1.0",
    licenseText: "Apache-2.0",
    isDocsList: false,
    pushedAt: "2026-12-25",
  });

  const noAssertionDocs = canonicalRepo({
    slug: "owner/awesome-guides",
    pushed_at: "2026-11-15",
    latest_release_at: "2026-11-01",
    license_spdx: "NOASSERTION",
    has_license: true,
    field_tags: ["learning"],
    form_tags: [],
  });
  assert.deepEqual(RepoFilters.multiSignalHealth(noAssertionDocs, "2026-12-26"), {
    tier: "recent",
    score: null,
    releaseText: "2026-11-01",
    licenseText: null,
    isDocsList: true,
    pushedAt: "2026-11-15",
  });

  const unlicensed = canonicalRepo({
    pushed_at: null,
    license_spdx: "MIT",
    has_license: false,
  });
  assert.equal(RepoFilters.multiSignalHealth(unlicensed, "2026-12-26").licenseText, null);
  assert.equal(RepoFilters.multiSignalHealth(unlicensed, "2026-12-26").tier, "stale");
});

test("computeFacetCounts computes dynamic facet counts honoring hidden repos, favorites, and summary search", () => {
  const repos = [
    canonicalRepo({
      slug: "a/ai-cli",
      lang: "Python",
      field_tags: ["ai-ml", "dev-tools"],
      form_tags: ["cli"],
      membership_status: "new",
    }),
    canonicalRepo({
      slug: "b/web-lib",
      lang: "TypeScript",
      field_tags: ["web-app"],
      form_tags: ["library"],
      membership_status: "stayed",
    }),
    canonicalRepo({
      slug: "c/awesome-list",
      lang: "Markdown",
      field_tags: ["learning"],
      form_tags: [],
      membership_status: "new",
    }),
    canonicalRepo({
      slug: "d/hidden-repo",
      lang: "Rust",
      field_tags: ["systems"],
      form_tags: ["cli"],
      membership_status: "new",
    }),
  ];
  const favSet = new Set(["a/ai-cli", "b/web-lib"]);
  const hiddenSet = new Set(["d/hidden-repo"]);
  const summaryMap = new Map([
    ["a/ai-cli", { goal: "Telemetry agent", fit: "DevOps" }],
    ["b/web-lib", { goal: "UI toolkit", fit: "Frontend" }],
    ["c/awesome-list", { goal: "Study resources", fit: "Learners" }],
  ]);

  const counts = RepoFilters.computeFacetCounts(repos, RepoFilters.defaultState(), favSet, hiddenSet, summaryMap);
  assert.equal(counts.excludeAi, 2);
  assert.equal(counts.excludeDocs, 2);
  assert.equal(counts.newOnly, 2);
  assert.equal(counts.favorites, 2);
  assert.equal(counts.fields["ai-ml"], 1);
  assert.equal(counts.fields["web-app"], 1);
  assert.equal(counts.fields.systems, 0);
  assert.equal(counts.forms.cli, 1);
  assert.equal(counts.forms.library, 1);

  const favFiltered = RepoFilters.computeFacetCounts(
    repos,
    { ...RepoFilters.defaultState(), favOnly: true, q: "telemetry" },
    favSet,
    hiddenSet,
    summaryMap,
  );
  assert.equal(favFiltered.favorites, 1);
  assert.equal(favFiltered.newOnly, 1);
  assert.equal(favFiltered.excludeAi, 0);
});
