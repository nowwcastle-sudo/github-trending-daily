import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflowPath = ".github/workflows/daily-refresh.yml";

async function workflowText() {
  return (await readFile(workflowPath, "utf8")).replace(/\r\n/g, "\n");
}

function assertInOrder(value, fragments) {
  let cursor = 0;
  for (const fragment of fragments) {
    const next = value.indexOf(fragment, cursor);
    assert.ok(next >= 0, `missing or out-of-order fragment: ${fragment}`);
    cursor = next + fragment.length;
  }
}

test("daily-refresh runs on ubuntu-latest with 6h cron, pinned SHAs, and least privilege", async () => {
  const workflow = await workflowText();
  assert.match(workflow, /^on:\n  schedule:\n    - cron: "7 3,9,15,21 \* \* \*"\n  workflow_dispatch:/m);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.doesNotMatch(workflow, /self-hosted|gh-trending-claude|queue-guard|observation-db|sqlite|npm test|claude-cli-runtime|generate-summary-bundles|setup-python|npm ci|python\s/i);

  const actions = [...workflow.matchAll(/uses:\s+([^\s#]+)/g)].map(match => match[1]);
  assert.ok(actions.length >= 4);
  assert.ok(actions.every(action => /@[a-f0-9]{40}$/.test(action)), "every action must be pinned to a 40-hex commit SHA");
  assert.match(workflow, /contents: write/);
  assert.match(workflow, /pages: write/);
  assert.match(workflow, /id-token: write/);
});

test("daily-refresh runs cloud pipeline steps in order with configurable model and rebase push retry", async () => {
  const workflow = await workflowText();
  assertInOrder(workflow, [
    "actions/checkout@",
    "actions/setup-node@",
    "node scripts/update-trending.mjs",
    "node scripts/derive-star-anchors.mjs",
    "node scripts/star-ticks.mjs record",
    "node scripts/star-ticks.mjs derive",
    "node scripts/generate-atom-feeds.mjs",
    "data/star-ticks-rolling.json",
    "git grep --cached -qE",
    "git pull --rebase origin main",
    "node scripts/build-pages-artifact.mjs",
    "node scripts/probe-production.mjs",
    "actions/upload-pages-artifact@",
    "actions/deploy-pages@",
  ]);

  assert.match(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.match(workflow, /ANTHROPIC_API_KEY:\s*\$\{\{\s*secrets\.ANTHROPIC_API_KEY\s*\}\}/);
  assert.match(workflow, /ENRICHMENT_MODEL:\s*\$\{\{\s*vars\.ENRICHMENT_MODEL \|\| 'claude-haiku-4-5'\s*\}\}/);
  assert.match(workflow, /TYPESAFE_API_KEY:\s*\$\{\{\s*secrets\.TYPESAFE_API_KEY\s*\}\}/);
  assert.match(workflow, /for attempt in 1 2 3; do[\s\S]*git push origin HEAD:main[\s\S]*git pull --rebase origin main[\s\S]*git rebase --abort/);
  assert.doesNotMatch(workflow, /--force|git add (?:\.|-A|--all)(?:\s|$)/);
});
