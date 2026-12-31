import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deriveStarAnchors, factsFromCatalog, runDeriveStarAnchorsCli } from "../scripts/derive-star-anchors.mjs";
import {
  MAX_OBSERVED_POINTS,
  RATE_LIMIT_RESERVE,
  collectRollingStarTicks,
  deriveStarHistoryV2,
  downsampleObserved,
  pruneRollingRuns,
  recordStarTicksFromCatalog,
  runStarTicksCli,
  validateRollingLedger,
} from "../scripts/star-ticks.mjs";

const OBSERVED_AT = "2026-09-02T00:02:00.000Z";
const daysBefore = days => new Date(Date.parse(OBSERVED_AT) - days * 86_400_000).toISOString();
const seconds = value => value.replace(/\.\d{3}Z$/, "Z");

function repository(overrides = {}) {
  return {
    slug: "Owner/Repo", display_slug: "Owner / Repo", stars: 1200,
    gain_daily: 100, gain_weekly: 300, gain_monthly: null, created_at: daysBefore(25),
    ...overrides,
  };
}
const facts = repositories => ({ observedAtUtc: OBSERVED_AT, repositories });

test("deriveStarAnchors emits created, weekly and daily anchors in time order and skips null gains", () => {
  const result = deriveStarAnchors(facts([repository()]));
  assert.equal(result.version, 1);
  assert.equal(result.generatedAt, OBSERVED_AT);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.anchors, {
    "Owner/Repo": [
      { at: seconds(daysBefore(25)), stars: 0, source: "github_created_at" },
      { at: "2026-08-26T00:02:00Z", stars: 900, source: "github_trending_gain_weekly" },
      { at: "2026-09-01T00:02:00Z", stars: 1100, source: "github_trending_gain_daily" },
    ],
  });
});

test("deriveStarAnchors drops non-monotonic, before_created, and negative anchors with warnings", () => {
  const nonMono = deriveStarAnchors(facts([repository({ stars: 5000, gain_daily: 2819, gain_weekly: 2085, created_at: daysBefore(400) })]));
  assert.deepEqual(nonMono.anchors["Owner/Repo"].map(anchor => anchor.source), ["github_trending_gain_daily"]);
  assert.deepEqual(nonMono.warnings, [{ slug: "Owner/Repo", code: "non_monotonic", source: "github_trending_gain_weekly" }]);

  const bad = deriveStarAnchors(facts([repository({ gain_weekly: 1300, gain_monthly: 1150 })]));
  assert.deepEqual(bad.anchors["Owner/Repo"].map(anchor => anchor.source), ["github_created_at", "github_trending_gain_daily"]);
  assert.deepEqual(bad.warnings.map(warning => warning.code).sort(), ["before_created", "negative"]);
});

test("factsFromCatalog converts data/catalog.json cleanly for deriveStarAnchors with zero warnings and real anchors", async () => {
  const catalog = JSON.parse(await readFile("data/catalog.json", "utf8"));
  const derived = deriveStarAnchors(factsFromCatalog(catalog));
  assert.equal(Object.keys(derived.anchors).length, catalog.repos.length);
  assert.deepEqual(derived.warnings, []);
  const reposWithAnchors = Object.values(derived.anchors).filter(list => list.length > 0).length;
  assert.ok(reposWithAnchors > 0, "expected non-empty anchors from catalog.json");

  const noCreated = deriveStarAnchors({
    observedAtUtc: OBSERVED_AT,
    repositories: [repository({ created_at: null })],
  });
  assert.deepEqual(noCreated.warnings, []);
  assert.deepEqual(noCreated.anchors["Owner/Repo"].map(a => a.source), [
    "github_trending_gain_weekly",
    "github_trending_gain_daily",
  ]);
});

test("runDeriveStarAnchorsCli writes anchors JSON from catalog or facts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "star-anchors-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const factsPath = join(directory, "facts.json");
  const outPath = join(directory, "data", "star-anchors.json");
  await writeFile(factsPath, JSON.stringify(facts([repository()])));
  const result = await runDeriveStarAnchorsCli({ factsPath, outPath });
  assert.equal(result.repositories, 1);
  const written = JSON.parse(await readFile(outPath, "utf8"));
  assert.equal(written.version, 1);
  assert.equal(written.anchors["Owner/Repo"].length, 3);
});

test("downsampleObserved caps at maxPoints while preserving first, last, and local peaks", () => {
  const points = [];
  const startMs = Date.parse("2026-08-20T00:00:00Z");
  for (let i = 0; i < 120; i += 1) {
    const stars = i === 37 ? 5000 : 100 + i * 5;
    points.push({ at: new Date(startMs + i * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"), stars, source: "github_rest" });
  }
  const sampled = downsampleObserved(points, MAX_OBSERVED_POINTS);
  assert.ok(sampled.length <= MAX_OBSERVED_POINTS);
  assert.equal(sampled[0].at, points[0].at);
  assert.equal(sampled.at(-1).at, points.at(-1).at);
  assert.ok(sampled.some(point => point.stars === 5000), "peak point must be preserved");
});

test("pruneRollingRuns keeps only runs within the 14-day window", () => {
  const now = "2026-09-15T00:00:00Z";
  const runs = [
    { at: "2026-08-30T00:00:00Z", run_id: "old", ticks: [] },
    { at: "2026-09-02T00:00:00Z", run_id: "keep1", ticks: [] },
    { at: "2026-09-14T23:00:00Z", run_id: "keep2", ticks: [] },
  ];
  assert.deepEqual(pruneRollingRuns(runs, now, 14).map(r => r.run_id), ["keep1", "keep2"]);
});

test("deriveStarHistoryV2 suppresses anchors on observed days and downsamples to <= 24 points", () => {
  const now = "2026-09-03T00:35:00Z";
  const rollingRuns = [
    { at: "2026-08-15T00:05:00Z", run_id: "0", ticks: [{ slug: "Owner/Repo", stars: 50 }] },
    { at: "2026-08-21T00:05:00Z", run_id: "1", ticks: [{ slug: "Owner/Repo", stars: 100 }] },
    { at: "2026-09-02T14:31:02Z", run_id: "2", ticks: [{ slug: "Owner/Repo", stars: 1310 }] },
    { at: "2026-09-03T00:05:00Z", run_id: "3", ticks: [{ slug: "Owner/Repo", unavailable: true }] },
  ];
  const anchors = {
    version: 1,
    generatedAt: now,
    anchors: {
      "owner/repo": [
        { at: "2026-08-04T00:02:00Z", stars: 100, source: "github_trending_gain_monthly" },
        { at: "2026-09-02T00:02:00Z", stars: 1200, source: "github_trending_gain_daily" },
      ],
    },
    warnings: [],
  };
  const history = deriveStarHistoryV2({ published: ["Owner/Repo"], rollingRuns, anchors, now });
  assert.equal(history.version, 2);
  assert.deepEqual(history.repositories, [{
    slug: "Owner/Repo",
    anchors: [{ at: "2026-08-04T00:02:00Z", stars: 100, source: "github_trending_gain_monthly" }],
    observed: [
      { at: "2026-08-21T00:05:00Z", stars: 100, source: "github_rest" },
      { at: "2026-09-02T14:31:02Z", stars: 1310, source: "github_rest" },
    ],
  }]);
});

test("collectRollingStarTicks checks rate limit reserve, appends run, and prunes stale runs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "rolling-ticks-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rollingPath = join(directory, "star-ticks-rolling.json");
  await writeFile(rollingPath, JSON.stringify({
    version: 1,
    generatedAt: "2026-09-02T00:00:00Z",
    windowDays: 14,
    runs: [
      { at: "2026-08-10T00:00:00Z", run_id: "stale", ticks: [{ slug: "Owner/Repo", stars: 5 }] },
      { at: "2026-09-02T00:00:00Z", run_id: "recent", ticks: [{ slug: "Owner/Repo", stars: 10 }] },
    ],
  }));

  const skipped = await collectRollingStarTicks({
    published: ["Owner/Repo"],
    rollingPath,
    token: "tok",
    runId: "skip-run",
    now: () => Date.parse("2026-09-03T00:00:00Z"),
    fetchImpl: async () => new Response(JSON.stringify({ resources: { core: { remaining: RATE_LIMIT_RESERVE - 1 } } }), { status: 200 }),
  });
  assert.equal(skipped.skipped, true);

  const result = await collectRollingStarTicks({
    published: ["Owner/Repo", "owner/gone"],
    rollingPath,
    token: "tok",
    runId: "run-2",
    now: () => Date.parse("2026-09-03T00:00:00Z"),
    sleep: async () => {},
    fetchImpl: async url => {
      if (String(url).endsWith("/rate_limit")) {
        return new Response(JSON.stringify({ resources: { core: { remaining: 500 } } }), { status: 200 });
      }
      if (String(url).endsWith("/repos/Owner/Repo")) {
        return new Response(JSON.stringify({ stargazers_count: 42, full_name: "Owner/Repo" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    },
  });
  assert.deepEqual(result, { skipped: false, totalRepos: 2, observed: 1, unavailable: 1, failed: 0, runs: 2 });
  const ledger = validateRollingLedger(JSON.parse(await readFile(rollingPath, "utf8")));
  assert.deepEqual(ledger.runs.map(r => r.run_id), ["recent", "run-2"]);
});

test("CLI derive generates minified star-history.json <= 60 KB from repo data", async t => {
  const catalog = JSON.parse(await readFile(new URL("../data/catalog.json", import.meta.url), "utf8"));
  const directory = await mkdtemp(join(tmpdir(), "star-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outPath = join(directory, "star-history.json");
  const result = await runStarTicksCli(["derive", "--out", outPath], {
    now: () => Date.parse("2026-12-30T03:47:14Z"),
  });
  assert.equal(result.repositories, catalog.repos.length);
  assert.ok(result.repositories >= 10 && result.repositories <= 75, `expected 10..75 repos, got ${result.repositories}`);
  const info = await stat(outPath);
  assert.ok(info.size <= 60 * 1024, `expected <= 60 KB, got ${info.size}`);
});

test("recordStarTicksFromCatalog records ticks from catalog.json, skips older/equal timestamps, and prunes stale runs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "star-record-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const catalogPath = join(directory, "catalog.json");
  const rollingPath = join(directory, "star-ticks-rolling.json");

  await writeFile(rollingPath, JSON.stringify({
    version: 1,
    generatedAt: "2026-09-02T03:07:00Z",
    windowDays: 14,
    runs: [
      { at: "2026-08-10T03:07:00Z", run_id: "stale", ticks: [{ slug: "Owner/Repo", stars: 10 }] },
      { at: "2026-09-02T03:07:00Z", run_id: "existing", ticks: [{ slug: "Owner/Repo", stars: 100 }] },
    ],
  }));

  await writeFile(catalogPath, JSON.stringify({
    version: 1,
    generatedAt: "2026-09-02T03:07:00.000Z",
    repos: [{ slug: "Owner/Repo", stars: 120 }],
  }));
  const skipped = await runStarTicksCli([
    "record", "--published", catalogPath, "--rolling", rollingPath, "--run-id", "replay-run",
  ]);
  assert.deepEqual(skipped, {
    skipped: true,
    reason: "timestamp_not_newer",
    at: "2026-09-02T03:07:00Z",
    latestAt: "2026-09-02T03:07:00Z",
  });

  await writeFile(catalogPath, JSON.stringify({
    version: 1,
    generatedAt: "2026-09-02T09:07:00.500Z",
    repos: [{ slug: "Owner/Repo", stars: 135 }, { slug: "org/two", stars: 40 }],
  }));
  const recorded = await recordStarTicksFromCatalog({
    catalogPath,
    rollingPath,
    runId: "run-new",
  });
  assert.deepEqual(recorded, {
    skipped: false,
    totalRepos: 2,
    observed: 2,
    runs: 2,
    at: "2026-09-02T09:07:00Z",
  });

  const ledger = validateRollingLedger(JSON.parse(await readFile(rollingPath, "utf8")));
  assert.deepEqual(ledger.runs.map(r => r.run_id), ["existing", "run-new"]);
  assert.deepEqual(ledger.runs[1].ticks, [
    { slug: "Owner/Repo", stars: 135 },
    { slug: "org/two", stars: 40 },
  ]);

  await assert.rejects(
    recordStarTicksFromCatalog({
      publishedDoc: { generatedAt: "2026-09-02T15:07:00Z", repos: [{ slug: "Owner/Repo", stars: -1 }] },
      rollingPath,
      runId: "bad-stars",
    }),
    /stars are invalid/,
  );

  const epochRollingPath = join(directory, "epoch-rolling.json");
  const epochResult = await recordStarTicksFromCatalog({
    publishedDoc: { generatedAt: "1970-01-01T00:00:00.000Z", repos: [{ slug: "Owner/Repo", stars: 1 }] },
    rollingPath: epochRollingPath,
    runId: "epoch-0",
  });
  assert.equal(epochResult.at, "1970-01-01T00:00:00Z");
});
