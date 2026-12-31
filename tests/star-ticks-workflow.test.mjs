import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

test("separate 2-hourly star-ticks workflow is removed and unified into daily-refresh", async () => {
  await assert.rejects(access(".github/workflows/star-ticks.yml"), { code: "ENOENT" });

  const workflow = (await readFile(".github/workflows/daily-refresh.yml", "utf8")).replace(/\r\n/g, "\n");
  assert.match(workflow, /node scripts\/star-ticks\.mjs record --published data\/catalog\.json --rolling data\/star-ticks-rolling\.json --run-id "\$\{\{ github\.run_id \}\}"/);
  assert.match(workflow, /node scripts\/star-ticks\.mjs derive/);
  assert.match(workflow, /data\/star-ticks-rolling\.json/);
  assert.doesNotMatch(workflow, /star-ticks\.yml/);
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
