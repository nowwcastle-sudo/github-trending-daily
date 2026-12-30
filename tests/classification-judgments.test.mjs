import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DEFAULT_TAG_THRESHOLD,
  FIELD_JUDGMENTS,
  FIELD_TAG_IDS,
  FORM_JUDGMENTS,
  FORM_TAG_IDS,
  TAG_RULE_VERSION,
  buildClassificationQuestions,
  buildClassificationState,
  classifyDeterministically,
  isDocsOrListRepository,
  resolveTags,
} from "../scripts/classification-judgments.mjs";

import {
  classifyRepository,
  resetTypeSafeClient,
  setTypeSafeClient,
} from "../scripts/typesafe-client.mjs";

const clientSource = await readFile(new URL("../scripts/typesafe-client.mjs", import.meta.url), "utf8");
const atomSource = await readFile(new URL("../scripts/generate_atom_feeds.py", import.meta.url), "utf8");

function pythonListedIds(source, name) {
  const block = source.match(new RegExp(`^${name} = \\(([^)]*)\\)`, "m"));
  assert.ok(block, `${name} must still be declared`);
  return [...block[1].matchAll(/"([a-z-]+)"/g)].map(match => match[1]);
}

test("Python Atom generator taxonomy matches classification-judgments exactly", () => {
  assert.deepEqual(pythonListedIds(atomSource, "FIELD_TAGS"), [...FIELD_TAG_IDS]);
  assert.deepEqual(pythonListedIds(atomSource, "FORM_TAGS"), [...FORM_TAG_IDS]);
  assert.equal(Number(atomSource.match(/^TAG_RULE_VERSION = (\d+)/m)[1]), TAG_RULE_VERSION);
});

test("pipeline modules import the taxonomy from classification-judgments", async () => {
  const trending = await readFile(new URL("../scripts/update-trending.mjs", import.meta.url), "utf8");
  const artifact = await readFile(new URL("../scripts/build-pages-artifact.mjs", import.meta.url), "utf8");
  const latest = await readFile(new URL("../scripts/update-latest-feed.mjs", import.meta.url), "utf8");
  for (const [name, source] of [
    ["update-trending.mjs", trending],
    ["build-pages-artifact.mjs", artifact],
    ["update-latest-feed.mjs", latest],
  ]) {
    assert.doesNotMatch(source, /const (?:FIELD|FORM)_(?:RULES|TAG_IDS) = \[/,
      `${name} must import the taxonomy, not restate it`);
    assert.doesNotMatch(source, /^const TAG_RULE_VERSION = \d+;/m,
      `${name} must import the tag rule version, not restate it`);
    assert.match(source, /from "\.\/classification-judgments\.mjs"/,
      `${name} must import from classification-judgments.mjs`);
  }
});

test("every judgment states its meaning without relying on its question id", () => {
  for (const judgment of [...FIELD_JUDGMENTS, ...FORM_JUDGMENTS]) {
    assert.ok(judgment.instructions.length > 40, `${judgment.id} needs instructions that carry the judgment`);
    assert.ok(judgment.criteria.true.length > 40, `${judgment.id} needs a yes criterion`);
    assert.ok(judgment.criteria.false.length > 40, `${judgment.id} needs a no criterion`);
  }
});

test("questions are emitted as one Noul per tag", () => {
  const questions = buildClassificationQuestions();
  assert.equal(questions.length, FIELD_TAG_IDS.length + FORM_TAG_IDS.length);
  assert.ok(questions.every(question => question.type === "noul"));
  assert.equal(new Set(questions.map(question => question.id)).size, questions.length);
});

test("state carries repository text and normalizes absent fields", () => {
  const state = buildClassificationState({
    slug: "ankitects/anki",
    description: "Anki is a smart spaced repetition flashcard program",
    primary_language: "Rust",
    topics: [],
    readme: "x".repeat(9000),
  });
  assert.equal(state.repository.slug, "ankitects/anki");
  assert.deepEqual(state.repository.topics, []);
  assert.equal(state.repository.readme_excerpt.length, 4000);

  const absent = buildClassificationState({ slug: "owner/name", topics: ["go"] });
  assert.equal(absent.repository.description, null);
  assert.equal(absent.repository.primary_language, null);
  assert.equal(absent.repository.readme_excerpt, null);

  assert.throws(() => buildClassificationState({ topics: [] }), /requires a slug/);
  assert.throws(() => buildClassificationState({ slug: "owner/name" }), /requires a topics array/);
});

test("resolved tags keep canonical order, threshold, and unclassified fallback", () => {
  const answers = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0]));
  answers["dev-tools"] = 0.91;
  answers["ai-ml"] = 0.74;
  answers["cli"] = 0.88;
  answers.agent = 0.62;
  const resolved = resolveTags(answers);
  assert.equal(resolved.tag_rule_version, TAG_RULE_VERSION);
  assert.deepEqual(resolved.field_tags, ["ai-ml", "dev-tools"]);
  assert.deepEqual(resolved.form_tags, ["agent", "cli"]);

  const none = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0.2]));
  assert.deepEqual(resolveTags(none).field_tags, ["unclassified"]);
  assert.deepEqual(resolveTags(none).form_tags, []);

  const sec = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0]));
  sec.security = DEFAULT_TAG_THRESHOLD;
  assert.deepEqual(resolveTags(sec).field_tags, ["security"]);
  assert.deepEqual(resolveTags(sec, { threshold: 0.75 }).field_tags, ["unclassified"]);
  assert.throws(() => resolveTags(sec, { threshold: 0 }), /threshold/);
  assert.throws(() => resolveTags(sec, { threshold: 1 }), /threshold/);
});

test("a missing or malformed probability fails loudly", () => {
  const answers = Object.fromEntries([...FIELD_TAG_IDS, ...FORM_TAG_IDS].map(id => [id, 0.1]));
  delete answers.systems;
  assert.throws(() => resolveTags(answers), /systems/);
  assert.throws(() => resolveTags({ ...answers, systems: 1.4 }), /systems/);
  assert.throws(() => resolveTags({ ...answers, systems: Number.NaN }), /systems/);
});

test("isDocsOrListRepository detects curated lists and excludes software tools", () => {
  assert.equal(isDocsOrListRepository({
    slug: "VoltAgent/awesome-design-md",
    description: "A collection of DESIGN.md files",
    topics: ["awesome-list"],
    field_tags: ["learning"],
    form_tags: [],
  }), true);
  assert.equal(isDocsOrListRepository({
    slug: "org/awesome-cli",
    description: "Awesome CLI tool",
    topics: ["awesome"],
    field_tags: ["dev-tools"],
    form_tags: ["cli"],
  }), false);
});

test("deterministic classifier returns canonical tags without live API", () => {
  const tags = classifyDeterministically({
    slug: "acme/agent-cli",
    description: "Autonomous AI coding agent CLI",
    primary_language: "Python",
    topics: ["llm", "cli"],
  });
  assert.equal(tags.tag_rule_version, TAG_RULE_VERSION);
  assert.ok(tags.field_tags.includes("ai-ml"));
  assert.ok(tags.form_tags.includes("agent"));
  assert.ok(tags.form_tags.includes("cli"));
});

test("classifyRepository falls back cleanly to deterministic classification on TypeSafe outage", async () => {
  setTypeSafeClient({
    async systemOne() {
      throw new Error("simulated 503 outage");
    },
  });
  try {
    const result = await classifyRepository({
      slug: "acme/agent-cli",
      description: "Autonomous AI coding agent CLI",
      primary_language: "Python",
      topics: ["llm", "cli"],
    });
    assert.equal(result.status, "verified");
    assert.ok(result.tags.field_tags.includes("ai-ml"));
    assert.ok(result.tags.form_tags.includes("agent"));
    assert.match(result.fallbackReason, /503/);
  } finally {
    resetTypeSafeClient();
  }
});

test("the SDK is never a static import of the pipeline's module graph", () => {
  assert.doesNotMatch(clientSource, /^import\s[^\n]*@typesafe-ai\/sdk/m);
  assert.match(clientSource, /await import\("@typesafe-ai\/sdk"\)/);
});
