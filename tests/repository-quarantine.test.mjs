// One broken repository must not stop the refresh: each anomaly below is isolated to its own
// repository; only systemic faults (credentials, rate limit, too many failures) stop the run.
import assert from "node:assert/strict";
import test from "node:test";

import { collectRepositoryEvents, QUARANTINE_LIMITS, SystemicError } from "../scripts/collect-repository-events.mjs";
import { collectStarTicks } from "../scripts/star-ticks.mjs";

const hex = number => number.toString(16).padStart(40, "0");
const HEAD = hex(1);
const BAD = "owner/bad";
const repos = (...slugs) => slugs.map(slug => ({ slug, default_branch: "main", default_branch_head_sha: HEAD }));
const EIGHT = repos(BAD, ...Array.from({ length: 7 }, (_, index) => `owner/ok-${index}`));
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

const commit = (slug, sha, parent) => ({
  sha, parents: parent ? [{ sha: parent }] : [], author: null,
  commit: { author: { date: "2026-08-27T00:00:00Z" }, committer: { date: "2026-08-27T00:00:00Z" } },
  html_url: `https://github.com/${slug}/commit/${sha}`,
});

// A linear history of `ahead` commits on top of the prior head, served 100 per page.
const history = (slug, ahead) => page => Array.from({ length: ahead + 1 }, (_, index) => index)
  .slice((page - 1) * 100, page * 100)
  .map(index => commit(slug, hex(index + 1), index < ahead ? hex(index + 2) : null));

function github({ bad = () => undefined, listings = {}, ahead = {}, calls = [] } = {}) {
  return async url => {
    const value = new URL(url);
    const [, , owner, name] = value.pathname.split("/");
    const slug = `${owner}/${name}`;
    calls.push(value.pathname);
    if (slug === BAD) {
      const answer = bad(value);
      if (answer !== undefined) return answer;
    }
    if (value.pathname.endsWith("/releases/latest")) return reply(404, {});
    if (value.pathname.endsWith("/releases")) return reply(200, []);
    if (value.pathname.endsWith("/commits")) return reply(200, listings[slug]?.(Number(value.searchParams.get("page"))) ?? []);
    if (value.pathname.includes("/compare/")) return reply(200, { status: "ahead", ahead_by: ahead[slug] });
    if (value.pathname.includes("/git/ref/")) return reply(200, { object: { sha: HEAD } });
    throw new Error(`unexpected ${url}`);
  };
}

const collect = (repositories, options = {}, previous = {}) => collectRepositoryEvents(repositories, {
  previous, fetchImpl: github(options), sleep: async () => {},
});
const priorFor = (slug, ahead) => ({ [slug]: { branch: "main", headSha: hex(ahead + 1) } });
const at = suffix => response => value => value.pathname.endsWith(suffix) ? response() : undefined;

const ANOMALIES = {
  "deleted or private (404)": [at("/releases")(() => reply(404, {})), /returned 404/],
  "blocked (451)": [at("/releases")(() => reply(451, {})), /returned 451/],
  "forbidden without rate limit (403)": [at("/releases")(() => reply(403, {})), /returned 403/],
  "persistent 500": [at("/releases")(() => reply(500, {})), /returned 500/],
  "rename redirect": [at("/releases")(() => { throw new TypeError("redirect"); }), /network-unclassified/],
  "changed response shape": [at("/releases")(() => reply(200, { items: [] })), /Invalid release inventory/],
  "missing fields": [at("/releases")(() => reply(200, [{ id: 1 }])), /Invalid release for/],
  "endless release pagination": [value => value.pathname.endsWith("/releases")
    ? reply(200, [], { link: `<https://api.github.com/repos/owner/bad/releases?per_page=100&page=${Number(value.searchParams.get("page")) + 1}>; rel="next"` })
    : undefined, /Invalid release pagination|Release page cap/],
};

for (const [label, [bad, reason]] of Object.entries(ANOMALIES)) {
  test(`${label} quarantines only that repository`, async () => {
    const events = await collect(EIGHT, { bad });
    assert.deepEqual(events.heads.map(head => head.slug), EIGHT.slice(1).map(repo => repo.slug));
    assert.deepEqual(events.quarantined.map(entry => entry.slug), [BAD]);
    assert.match(events.quarantined[0].reason, reason);
  });
}

test("a quarantined repository is re-evaluated and returns on the next run", async () => {
  assert.equal((await collect(EIGHT, { bad: at("/releases")(() => reply(404, {})) })).heads.length, 7);
  const healthy = await collect(EIGHT);
  assert.equal(healthy.heads.length, 8);
  assert.deepEqual(healthy.quarantined, []);
  assert.deepEqual(healthy.rebaselined, []);
});

test("quarantine ratio boundary: a quarter is tolerated, more is systemic", async () => {
  assert.equal(QUARANTINE_LIMITS.maxRatio, 0.25);
  const failing = count => {
    const fetchImpl = github();
    const slugs = new Set(EIGHT.slice(0, count).map(repo => repo.slug));
    return collectRepositoryEvents(EIGHT, {
      fetchImpl: async url => slugs.has(new URL(url).pathname.split("/").slice(2, 4).join("/")) ? reply(404, {}) : fetchImpl(url),
    });
  };
  assert.equal((await failing(2)).heads.length, 6);
  await assert.rejects(failing(3), error => error instanceof SystemicError && /3 of 8/.test(error.message));
});

for (const [label, response] of Object.entries({
  "rejected token": () => reply(401, {}),
  "primary rate limit": () => reply(403, {}, { "x-ratelimit-remaining": "0" }),
  "secondary rate limit": () => reply(403, {}, { "retry-after": "60" }),
  "exhausted 429": () => reply(429, {}),
})) {
  test(`${label} is systemic and stops the run`, async () => {
    await assert.rejects(collect(EIGHT, { bad: at("/releases")(response) }), SystemicError);
  });
}

test("commit gap boundary: 7999 fast-forwards, 8000 is re-baselined after one comparison", async () => {
  const run = async ahead => {
    const calls = [];
    const events = await collect(repos("owner/ok-0"), {
      listings: { "owner/ok-0": history("owner/ok-0", ahead) }, ahead: { "owner/ok-0": ahead }, calls,
    }, priorFor("owner/ok-0", ahead));
    return { events, pages: calls.filter(path => path.endsWith("/commits")).length };
  };
  const within = await run(7999);
  assert.equal(within.events.heads[0].transition, "fast_forward");
  assert.equal(within.events.commits.length, 7999);
  assert.deepEqual(within.events.rebaselined, []);
  const over = await run(8000);
  assert.equal(over.events.heads[0].transition, "history_rewritten");
  assert.equal(over.events.commits.length, 0);
  assert.equal(over.pages, 1);
  assert.match(over.events.rebaselined[0].reason, /8000 commits/);
});

test("a busy repository that pushes during the comparison is still re-baselined", async () => {
  const fetchImpl = github({ listings: { "owner/ok-0": history("owner/ok-0", 100) }, ahead: { "owner/ok-0": 12000 } });
  const events = await collectRepositoryEvents(repos("owner/ok-0"), {
    previous: priorFor("owner/ok-0", 12000), sleep: async () => {},
    fetchImpl: async url => url.includes("/git/ref/") ? reply(200, { object: { sha: hex(99999) } }) : fetchImpl(url),
  });
  assert.equal(events.heads[0].transition, "history_rewritten");
  assert.equal(events.rebaselined.length, 1);
});

test("an ordinary two-page advance is unaffected by the gap preflight", async () => {
  const events = await collect(repos("owner/ok-0"), {
    listings: { "owner/ok-0": history("owner/ok-0", 150) }, ahead: { "owner/ok-0": 150 },
  }, priorFor("owner/ok-0", 150));
  assert.equal(events.heads[0].transition, "fast_forward");
  assert.equal(events.commits.length, 150);
});

test("one malformed star response does not stop the tick run", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "tick-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(directory, "daily.jsonl"), `{"version":1}${String.fromCharCode(10)}`);
  const result = await collectStarTicks({
    tier: "a", published: [BAD, "owner/ok-0"], ticksDir: directory, dailyPath: join(directory, "daily.jsonl"), token: "t", runId: "1",
    fetchImpl: async url => {
      if (url.endsWith("/rate_limit")) return reply(200, { resources: { core: { remaining: 5000 } } });
      return url.endsWith(BAD) ? new Response("<html>", { status: 200 }) : reply(200, { stargazers_count: 3, full_name: "owner/ok-0" });
    },
  }).catch(error => error);
  assert.equal(result.failed, 1, result.message);
  assert.equal(result.observed, 1);
});
