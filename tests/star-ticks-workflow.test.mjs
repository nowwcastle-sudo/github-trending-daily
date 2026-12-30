import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const workflowPath = ".github/workflows/star-ticks.yml";

async function text(path) {
  return (await readFile(path, "utf8")).replace(/\r\n/g, "\n");
}

test("star ticks run every 2 hours on ubuntu-latest without Pages deploy or daily-refresh contention", async () => {
  const workflow = await text(workflowPath);
  assert.match(workflow, /^name: Star ticks$/m);
  assert.match(workflow, /cron: "23 \*\/2 \* \* \*"/);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /group: star-ticks/);
  assert.match(workflow, /contents: write/);
  assert.doesNotMatch(workflow, /pages: write|deploy-pages|upload-pages-artifact|star-daily\.jsonl|data\/star-ticks\/\*\.jsonl|observation-db|sqlite|self-hosted/);

  const actions = [...workflow.matchAll(/uses:\s+([^\s#]+)/g)].map(match => match[1]);
  assert.ok(actions.length >= 2);
  assert.ok(actions.every(action => /@[a-f0-9]{40}$/.test(action)));
});

test("star ticks update only rolling ledger and star-history.json with rebase retry", async () => {
  const workflow = await text(workflowPath);
  const secrets = [...workflow.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(match => match[1]);
  assert.deepEqual([...new Set(secrets)], ["GITHUB_TOKEN"]);

  assert.match(workflow, /node scripts\/star-ticks\.mjs collect/);
  assert.match(workflow, /node scripts\/star-ticks\.mjs derive/);
  assert.match(workflow, /data\/star-ticks-rolling\.json\|star-history\.json/);
  assert.match(workflow, /git add -- data\/star-ticks-rolling\.json star-history\.json/);
  assert.match(workflow, /git grep --cached -qE/);
  assert.match(workflow, /for attempt in 1 2 3; do[\s\S]*git push origin HEAD:main[\s\S]*git pull --rebase origin main[\s\S]*git rebase --abort/);
  assert.doesNotMatch(workflow, /--force/);
});

test("tracked rolling ledger and star-anchors are valid JSON", async () => {
  const rolling = JSON.parse(await readFile("data/star-ticks-rolling.json", "utf8"));
  assert.equal(rolling.version, 1);
  assert.equal(rolling.windowDays, 14);
  assert.ok(Array.isArray(rolling.runs));

  const anchors = JSON.parse(await readFile("data/star-anchors.json", "utf8"));
  assert.deepEqual(Object.keys(anchors).sort(), ["anchors", "generatedAt", "version", "warnings"]);
  assert.equal(anchors.version, 1);
});
