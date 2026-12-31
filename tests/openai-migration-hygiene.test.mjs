import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const FORBIDDEN_PATTERNS = [
  ["ANTHROPIC", "API_KEY"].join("_"),
  ["api", "anthropic", "com"].join("."),
  ["anthropic", "version"].join("-"),
  ["claude", "haiku"].join("-"),
  ["claude", "sonnet"].join("-"),
  ["build", "Anthropic", "Prompt"].join(""),
  ["request", "Anthropic", "Summaries"].join(""),
  ["sk", "ant", ""].join("-"),
];

const FORBIDDEN_RE = new RegExp(
  FORBIDDEN_PATTERNS.map(token => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  "i",
);

async function collectFiles(dirRel) {
  const fullDir = path.join(ROOT, dirRel);
  const entries = await readdir(fullDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = path.posix.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(rel));
    } else if (/\.(?:mjs|js|yml|yaml|md)$/i.test(entry.name)) {
      files.push(rel);
    }
  }
  return files;
}

test("repository scripts, src, workflows, READMEs, and tests contain zero Anthropic API/model/symbol references", async () => {
  const targets = [
    ...(await collectFiles("scripts")),
    ...(await collectFiles("src")),
    ...(await collectFiles(".github/workflows")),
    ...(await collectFiles("tests")),
  ];
  const rootEntries = await readdir(ROOT, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (entry.isFile() && /^README(?:\.[A-Za-z-]+)?\.md$/i.test(entry.name)) {
      targets.push(entry.name);
    }
  }

  const violations = [];
  for (const relPath of targets.sort()) {
    const content = await readFile(path.join(ROOT, relPath), "utf8");
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const match = FORBIDDEN_RE.exec(line);
      if (!match) continue;
      if (
        relPath === "tests/daily-refresh-workflow.test.mjs"
        && /assert\.doesNotMatch\(/.test(line)
      ) {
        continue;
      }
      violations.push(`${relPath}:${index + 1} (${match[0]})`);
    }
  }

  assert.deepEqual(violations, [], `Unexpected Anthropic references found:\n${violations.join("\n")}`);
});

test("legitimate third-party repository and CLI references remain intact while Anthropic API symbols are gone", async () => {
  const atomTests = await readFile(path.join(ROOT, "tests/atom-feeds.test.mjs"), "utf8");
  assert.match(atomTests, /free-claude-code/);

  const filterTests = await readFile(path.join(ROOT, "tests/repo-filters.test.mjs"), "utf8");
  assert.match(filterTests, /Claude GPT/);

  const enrichmentSource = await readFile(path.join(ROOT, "scripts/llm-enrichment.mjs"), "utf8");
  assert.match(enrichmentSource, /INSTALL_COMMAND_RE[\s\S]*\|claude\|/);
  assert.match(enrichmentSource, /https:\/\/api\.openai\.com\/v1\/chat\/completions/);
  assert.match(enrichmentSource, /OPENAI_API_KEY/);
  assert.match(enrichmentSource, /export function buildOpenAiPrompt/);
  assert.match(enrichmentSource, /export async function requestOpenAiSummaries/);
});
