import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ATOM_NAMESPACE,
  HELD_SUMMARY_PREFIX,
  SITE_URL,
  currentSummary,
  generateAtomFeeds,
  loadJson,
  runAtomFeedsCli,
  selectChangeEvents,
  validateAtomPublication,
} from "../scripts/generate-atom-feeds.mjs";
import { validateChangesAtom, validateCurrentAtom } from "../scripts/probe-production.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SNAPSHOT_ID = "20260828182000-8d3e67704ec19f12";
const GENERATED_AT = "2026-08-28T18:20:00.000Z";
const STATS_DATE = "2026-08-29";
const REPOS = [
  ["tt-a1i/archify", "tt-a1i/archify"],
  ["alishahryar1/free-claude-code", "Alishahryar1/free-claude-code"],
  ["conardli/garden-skills", "ConardLi/garden-skills"],
  ["browser-use/browser-use", "browser-use/browser-use"],
  ["k-dense-ai/scientific-agent-skills", "K-Dense-AI/scientific-agent-skills"],
];

function runSnapshotId(generatedAt) {
  const timestamp = generatedAt.replace(/\D/g, "").slice(0, 14);
  const digest = createHash("sha256").update(`${generatedAt}|run-context-v1`, "utf8").digest("hex").slice(0, 16);
  return `${timestamp}-${digest}`;
}

function catalogPayload() {
  return {
    version: 1,
    snapshotId: SNAPSHOT_ID,
    generatedAt: GENERATED_AT,
    statsDate: STATS_DATE,
    exited: [],
    repos: REPOS.map(([, displaySlug], index) => ({
      slug: displaySlug,
      name: displaySlug.replace("/", " / "),
      desc: `Description ${index}`,
      lang: "Python",
      color: "#3572a5",
      topics: ["testing"],
      stars: 100 + index,
      forks: index,
      issues: index,
      contributors: index + 1,
      pushed_at: "2026-08-28",
      latest_release: null,
      rank_daily: index + 1,
      rank_weekly: null,
      rank_monthly: null,
      stars_daily: 10 + index,
      stars_weekly: null,
      stars_monthly: null,
      tag_rule_version: 2,
      field_tags: ["dev-tools"],
      form_tags: ["cli"],
      is_docs_list: false,
      summary_status: "verified",
      membership_status: index === 0 ? "new" : "stayed",
      signal: null,
    })),
  };
}

function membershipPayload(catalog = catalogPayload()) {
  return {
    version: 1,
    baselineAt: GENERATED_AT,
    snapshots: [{
      snapshotId: catalog.snapshotId,
      generatedAt: catalog.generatedAt,
      statsDate: catalog.statsDate,
      slugs: catalog.repos.map(repo => repo.slug),
    }],
    exited: [],
    events: [{
      snapshotId: catalog.snapshotId,
      generatedAt: catalog.generatedAt,
      statsDate: catalog.statsDate,
      ordinal: 0,
      slug: REPOS[0][0],
      displaySlug: REPOS[0][1],
      status: "new",
    }],
  };
}

function summariesPayload(catalog = catalogPayload()) {
  return Object.fromEntries(
    catalog.repos.map(repo => [repo.slug, { goal: `Goal for ${repo.slug}` }]),
  );
}

function extractEntries(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(match => match[1]);
}

function tagText(entryXml, name) {
  return new RegExp(`<${name}(?:\\s+[^>]*)?>([\\s\\S]*?)</${name}>`).exec(entryXml)?.[1] ?? null;
}

test("generates and validates Atom feeds in pure Node and stays idempotent", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-gen-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  const membership = membershipPayload(catalog);
  const summaries = summariesPayload(catalog);

  const changed = await generateAtomFeeds(catalog, membership, feedPath, changesPath, summaries);
  assert.equal(changed, true);

  const [feedXml, changesXml] = await Promise.all([readFile(feedPath, "utf8"), readFile(changesPath, "utf8")]);
  assert.match(feedXml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
  assert.ok(feedXml.includes(`<feed xmlns="${ATOM_NAMESPACE}">`));
  assert.equal(extractEntries(feedXml).length, REPOS.length);
  assert.equal(extractEntries(changesXml).length, 1);

  assert.equal(validateCurrentAtom(feedXml, catalog).length, REPOS.length);
  assert.equal(validateChangesAtom(changesXml, catalog).length, 1);

  assert.equal(await generateAtomFeeds(catalog, membership, feedPath, changesPath, summaries), false);
  assert.deepEqual(
    await validateAtomPublication(catalog, membership, feedPath, changesPath, summaries),
    { current: REPOS.length, changes: 1 },
  );
});

test("empty description falls back to summaries.en.goal and held prefix", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-summary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  catalog.repos[0].desc = "";
  catalog.repos[1].desc = "  Held repo desc  ";
  catalog.repos[1].summary_status = "held";
  catalog.repos[2].desc = "";
  catalog.repos[2].summary_status = "held";

  const membership = membershipPayload(catalog);
  const summaries = summariesPayload(catalog);

  await generateAtomFeeds(catalog, membership, feedPath, changesPath, summaries);
  const feedXml = await readFile(feedPath, "utf8");
  const entries = extractEntries(feedXml);
  assert.equal(tagText(entries[0], "summary"), `Goal for ${catalog.repos[0].slug}`);
  assert.equal(tagText(entries[1], "summary"), `${HELD_SUMMARY_PREFIX}Held repo desc`);
  assert.equal(tagText(entries[2], "summary"), `${HELD_SUMMARY_PREFIX}${catalog.repos[2].name}`);
  assert.equal(currentSummary({ summary_status: "verified", desc: "OK", name: "o/r" }), "OK");
});

test("visible change event uses display casing and lowercase encoded id", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-casing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  const membership = membershipPayload(catalog);
  membership.events = [{
    snapshotId: SNAPSHOT_ID,
    generatedAt: GENERATED_AT,
    statsDate: STATS_DATE,
    ordinal: 1,
    slug: "alishahryar1/free-claude-code",
    displaySlug: "Alishahryar1/free-claude-code",
    status: "reentered",
  }];

  await generateAtomFeeds(catalog, membership, feedPath, changesPath, summariesPayload(catalog));
  const changesXml = await readFile(changesPath, "utf8");
  const [entry] = extractEntries(changesXml);
  assert.ok(tagText(entry, "id").includes("alishahryar1%2Ffree-claude-code"));
  assert.equal(tagText(entry, "title"), "Alishahryar1/free-claude-code 재진입");
  assert.ok(entry.includes('<link rel="alternate" type="text/html" href="https://github.com/Alishahryar1/free-claude-code" />'));
});

test("events are capped at 100 newest-first with ordinal tie-breaker", () => {
  const events = [];
  for (let idx = 0; idx < 120; idx += 1) {
    const hour = String(10 + Math.floor(idx / 60)).padStart(2, "0");
    const minute = String(idx % 60).padStart(2, "0");
    const ts = `2026-08-28T${hour}:${minute}:00.000Z`;
    events.push({
      snapshotId: runSnapshotId(ts),
      generatedAt: ts,
      statsDate: STATS_DATE,
      ordinal: idx,
      slug: `org/repo-${idx}`,
      displaySlug: `Org/Repo-${idx}`,
      status: "new",
    });
  }
  const selected = selectChangeEvents({ events });
  assert.equal(selected.length, 100);
  assert.equal(selected[0].displaySlug, "Org/Repo-119");
  assert.equal(selected[99].displaySlug, "Org/Repo-20");
});

test("strict JSON rejects duplicate keys without leaking sentinel value or path", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-dup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sentinel = "sensitive-duplicate-value-do-not-echo";
  const path = join(root, "duplicate.json");
  await writeFile(path, `{"snapshotId":"first","snapshotId":"${sentinel}"}`, "utf8");

  let caught;
  try {
    await loadJson(path);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught.message, "Atom input is invalid");
  assert.equal(String(caught.stack ?? "").includes(sentinel), false);
  assert.equal(String(caught.stack ?? "").includes(path), false);
});

test("failed write restores both last-good files without leaving temp artifacts", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  const membership = membershipPayload(catalog);
  const summaries = summariesPayload(catalog);

  await generateAtomFeeds(catalog, membership, feedPath, changesPath, summaries);
  const beforeFeed = await readFile(feedPath, "utf8");
  const beforeChanges = await readFile(changesPath, "utf8");

  const mutatedMembership = structuredClone(membership);
  mutatedMembership.events = [];

  await assert.rejects(
    generateAtomFeeds(catalog, mutatedMembership, feedPath, changesPath, summaries, {
      async writeFiles(entries) {
        assert.equal(entries.length, 2);
        throw new Error("injected write failure");
      },
    }),
    /injected write failure/,
  );

  assert.equal(await readFile(feedPath, "utf8"), beforeFeed);
  assert.equal(await readFile(changesPath, "utf8"), beforeChanges);

  // Also test real atomicWriteFiles rollback when second target fails during install staging
  const dirConflictFeed = join(root, "conflict-feed.xml");
  const dirConflictChanges = join(root, "conflict-changes.xml");
  await writeFile(dirConflictFeed, "keep-feed", "utf8");
  await mkdir(dirConflictChanges, { recursive: true });

  await assert.rejects(
    generateAtomFeeds(catalog, mutatedMembership, dirConflictFeed, dirConflictChanges, summaries),
  );
  assert.equal(await readFile(dirConflictFeed, "utf8"), "keep-feed");
  const remaining = await readdir(root);
  assert.equal(remaining.some(name => name.includes(".pending-") || name.includes(".backup-")), false);
});

test("escapes XML entities (&, <, >, quote) and round-trips through validateAtomPublication", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-xml-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  catalog.repos[0].desc = 'Tool for A & B <tag> "quoted" \'apos\'';
  const membership = membershipPayload(catalog);
  const summaries = summariesPayload(catalog);

  await generateAtomFeeds(catalog, membership, feedPath, changesPath, summaries);
  const feedXml = await readFile(feedPath, "utf8");
  assert.ok(feedXml.includes('Tool for A &amp; B &lt;tag&gt; "quoted" \'apos\''));
  assert.deepEqual(
    await validateAtomPublication(catalog, membership, feedPath, changesPath, summaries),
    { current: REPOS.length, changes: 1 },
  );

  // Control characters must be rejected
  const badCatalog = catalogPayload();
  badCatalog.repos[0].desc = "bad\u0007control";
  await assert.rejects(
    generateAtomFeeds(badCatalog, membership, join(root, "bad-feed.xml"), join(root, "bad-changes.xml"), summaries),
    /Atom input is invalid/,
  );
});

test("validateCatalog allows additive health and actionability fields on repos", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-health-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  catalog.repos[0] = {
    ...catalog.repos[0],
    latest_release_at: "2026-08-20",
    has_release: true,
    license_spdx: "MIT",
    has_license: true,
    install_command: "pip install archify",
    snapshot_count: 3,
    reentry_count: 1,
    health_score: 92,
  };
  const membership = membershipPayload(catalog);

  assert.equal(await generateAtomFeeds(catalog, membership, feedPath, changesPath, summariesPayload(catalog)), true);
  assert.deepEqual(
    await validateAtomPublication(catalog, membership, feedPath, changesPath, summariesPayload(catalog)),
    { current: REPOS.length, changes: 1 },
  );
});

test("validateAtomPublication rejects unsafe XML constructs (DOCTYPE, ENTITY, PI, duplicate attrs, unescaped text, bad entity)", async t => {
  const root = await mkdtemp(join(tmpdir(), "atom-bad-xml-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feedPath = join(root, "feed.xml");
  const changesPath = join(root, "changes.xml");
  const catalog = catalogPayload();
  const membership = membershipPayload(catalog);
  const summaries = summariesPayload(catalog);

  await generateAtomFeeds(catalog, membership, feedPath, changesPath, summaries);
  const validFeed = await readFile(feedPath, "utf8");

  const mutatedCases = [
    "",
    `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE feed [<!ENTITY xxe "bad">]>\n${validFeed.replace(/^<\?xml[^>]*>\s*/, "")}`,
    validFeed.replace("<feed ", '<?custom pi?><feed '),
    validFeed.replace('<summary type="text">', '<summary type="text" type="text">'),
    validFeed.replace("</entry>", ""),
    validFeed.replace("Description 0", "Description & 0"),
    validFeed.replace("Description 0", "Description &unknown; 0"),
    validFeed.replace("Description 0", "Description &#0; 0"),
    validFeed.replace("Description 0", "Description < 0"),
    validFeed.replace("Description 0", "Description 0<script>alert(1)</script>"),
    validFeed.replace(`<title>${catalog.repos[0].slug}</title>`, `<title>${catalog.repos[0].slug}<img src="x"/></title>`),
    validFeed.replace("  <entry>", "  <entry>\n    <script>alert(1)</script>"),
    validFeed.replace("  <author>", "  <script>alert(1)</script>\n  <author>"),
    validFeed.replace(`<name>GITHUB INSIGHT</name>`, `<name>GITHUB INSIGHT</name><script>alert(1)</script>`),
    `${"<a>".repeat(15000)}${"</a>".repeat(15000)}`,
  ];

  for (const badXml of mutatedCases) {
    await writeFile(feedPath, badXml, "utf8");
    await assert.rejects(
      validateAtomPublication(catalog, membership, feedPath, changesPath, summaries),
      error => error instanceof Error && error.message === "Atom input is invalid" && !(error instanceof RangeError),
    );
  }
});

test("no sqlite references, GITHUB INSIGHT branding, and CLI validate-only parity", async () => {
  const source = await readFile(join(ROOT, "scripts", "generate-atom-feeds.mjs"), "utf8");
  assert.equal(source.includes("sqlite"), false);
  assert.ok(source.includes(SITE_URL));
  assert.ok(source.includes('"GITHUB INSIGHT — Current repositories"'));
  assert.ok(source.includes('"GITHUB INSIGHT — New and re-entered repositories"'));

  const code = await runAtomFeedsCli(["--validate-only"]);
  assert.equal(code, 0);
});
