import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderMarkdown } from "../src/readme-markdown.js";

const M3_FILES = [
  "src/readme-markdown.js",
  "src/export.js",
  "src/firebase-client.js",
  "src/favorite-sync.js",
  "src/auth-lifecycle.js",
];

function firestoreFullMatch(pattern, value) {
  return new RegExp(`^(?:${pattern})$`).test(value);
}

function evaluateJoinedFavoritesRule(favorites, rulesText) {
  if (!Array.isArray(favorites)) return false;
  if (favorites.length > 500) return false;
  if (favorites.length !== new Set(favorites).size) return false;
  if (favorites.length === 0) return true;
  if (favorites.some(item => typeof item !== "string")) return false;
  const joined = favorites.join(",");
  if (joined.length > 101000) return false;
  if (joined.split(",").length !== favorites.length) return false;
  const matchesPatterns = [...rulesText.matchAll(/\.matches\('([^']+)'\)/g)].map(m =>
    m[1].replace(/\\\\/g, "\\"),
  );
  assert.equal(matchesPatterns.length, 2);
  if (!firestoreFullMatch(matchesPatterns[0], joined)) return false;
  if (firestoreFullMatch(matchesPatterns[1], joined)) return false;
  return true;
}

test("firestore.rules enforces O(1) list-join slug integrity within 1,000-expression bounds", async () => {
  const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
  assert.match(rules, /function isOwner\(\)/);
  assert.match(rules, /function validDocument\(\)/);
  assert.match(rules, /request\.resource\.data\.keys\(\)\.hasOnly\(\['favorites', 'updatedAt'\]\)/);
  assert.match(rules, /request\.resource\.data\.keys\(\)\.hasAll\(\['favorites', 'updatedAt'\]\)/);
  assert.match(rules, /request\.resource\.data\.favorites is list/);
  assert.match(rules, /request\.resource\.data\.favorites\.size\(\) <= 500/);
  assert.match(rules, /request\.resource\.data\.favorites\.size\(\) == request\.resource\.data\.favorites\.toSet\(\)\.size\(\)/);
  assert.match(rules, /request\.resource\.data\.favorites\.join\(','\)\.size\(\) <= 101000/);
  assert.match(rules, /request\.resource\.data\.favorites\.join\(','\)\.split\(','\)\.size\(\) == request\.resource\.data\.favorites\.size\(\)/);
  assert.match(rules, /request\.resource\.data\.updatedAt == request\.time/);
  assert.doesNotMatch(rules, /\bfor\b|\bmap\b|\bfilter\b/);

  assert.equal(
    rules.includes(
      "request.resource.data.favorites.join(',').matches('^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}(,[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100})*$')",
    ),
    true,
  );
  assert.equal(
    rules.includes(
      "!request.resource.data.favorites.join(',').matches('(^|.*[,/])\\\\.{1,2}([,/].*|$)')",
    ),
    true,
  );

  assert.equal(evaluateJoinedFavoritesRule([], rules), true);
  assert.equal(evaluateJoinedFavoritesRule([".github/actions", "owner/repo.js", "foo..bar/baz"], rules), true);
  const fiveHundred = Array.from({ length: 500 }, (_, index) => `o/r${index}`);
  assert.equal(evaluateJoinedFavoritesRule(fiveHundred, rules), true);
  assert.equal(evaluateJoinedFavoritesRule([...fiveHundred, "o/r500"], rules), false);

  for (const invalid of [
    [123],
    [null],
    [{}],
    ["bad"],
    ["a/b/c"],
    ["a,b/c"],
    ["a/b,c/d"],
    ["../x"],
    ["./x"],
    ["a/."],
    ["a/.."],
    ["a/b,../c"],
    [`${"a".repeat(101)}/repo`],
    [`owner/${"b".repeat(101)}`],
  ]) {
    assert.equal(evaluateJoinedFavoritesRule(invalid, rules), false, `expected reject for ${JSON.stringify(invalid)}`);
  }
});

test("M3 modules contain zero hardcoded Korean strings and zero dead comments", async () => {
  for (const relPath of [...M3_FILES, "firestore.rules"]) {
    const content = await readFile(new URL(`../${relPath}`, import.meta.url), "utf8");
    assert.doesNotMatch(content, /[\uAC00-\uD7A3]/, `${relPath} must not contain hardcoded Korean`);
    assert.doesNotMatch(content, /\/\*[\s\S]*?\*\//, `${relPath} must not contain block comments`);
    assert.doesNotMatch(content, /(^|\s)\/\/(?!\/)/m, `${relPath} must not contain line comments`);
  }
});

test("all i18n keys referenced by M3 exist in all 5 locale bundles", async () => {
  const firebaseSource = await readFile(new URL("../src/firebase-client.js", import.meta.url), "utf8");
  const syncSource = await readFile(new URL("../src/favorite-sync.js", import.meta.url), "utf8");
  const markdownSource = await readFile(new URL("../src/readme-markdown.js", import.meta.url), "utf8");

  const referencedKeys = new Set();
  for (const source of [firebaseSource, syncSource, markdownSource]) {
    for (const match of source.matchAll(/["']((?:account|sync|readme)\.[A-Za-z0-9_.]+)["']/g)) {
      referencedKeys.add(match[1]);
    }
  }
  assert.ok(referencedKeys.size >= 25);

  for (const locale of ["en", "ko", "zh-CN", "es", "ja"]) {
    const bundle = JSON.parse(await readFile(new URL(`../data/i18n/${locale}.json`, import.meta.url), "utf8"));
    for (const key of referencedKeys) {
      assert.equal(typeof bundle[key], "string", `${locale}.json missing ${key}`);
      assert.ok(bundle[key].length > 0, `${locale}.json empty ${key}`);
    }
  }
});

test("readme-markdown blocks third-party tracking images while keeping GitHub badge links and balanced URLs", () => {
  const source = {
    repositoryUrl: "https://github.com/owner/repo",
    blobSha: "a".repeat(40),
    commitSha: "b".repeat(40),
  };
  const html = renderMarkdown(
    [
      "[![Status](https://img.shields.io/badge/ok-green)](https://ci.example.com)",
      "[![Avatar](https://avatars.githubusercontent.com/u/1)](https://github.com/owner)",
      "[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))",
      "![Beacon](https://evil.example/track.gif)",
    ].join("\n\n"),
    source,
  );
  assert.match(html, /<a href="https:\/\/ci\.example\.com\/" target="_blank" rel="noopener noreferrer"><button type="button" class="readme-ext-img"/);
  assert.match(html, /<a href="https:\/\/github\.com\/owner" target="_blank" rel="noopener noreferrer"><img src="https:\/\/avatars\.githubusercontent\.com\/u\/1" alt="Avatar"><\/a>/);
  assert.match(html, /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)" target="_blank" rel="noopener noreferrer">Wiki<\/a>/);
  assert.doesNotMatch(html, /evil\.example\/track\.gif[^"]*"><img/);
  assert.doesNotMatch(html, /<img src="https:\/\/evil\.example/);
});

test("export.js source contains CSV | and ; formula defense and excludeDocs filter", async () => {
  const exportSource = await readFile(new URL("../src/export.js", import.meta.url), "utf8");
  assert.match(exportSource, /\[=\+\\-@\|;\]/);
  assert.match(exportSource, /excludeDocs:\s*value\.excludeDocs\s*===\s*true/);
  assert.match(exportSource, /EXCLUDES\s*=\s*new Set\(\["ai",\s*"docs",\s*"ai,docs"\]\)/);
});
