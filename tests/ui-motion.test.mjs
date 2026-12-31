import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as UiMotion from "../src/ui-motion.js";

test("period gain preserves source zero and rejects all or missing values", () => {
  const repo = { stars_daily: 0, stars_monthly: 4200 };

  assert.equal(UiMotion.periodGain(repo, "all"), null);
  assert.equal(UiMotion.periodGain(repo, "daily"), 0);
  assert.equal(UiMotion.periodGain(repo, "weekly"), null);
  assert.equal(UiMotion.periodGain(repo, "monthly"), 4200);
});

test("HOT follows only the selected period gain", () => {
  const repo = { stars_daily: 1400, stars_weekly: 1400, stars_monthly: 4200 };

  assert.deepEqual(
    JSON.parse(JSON.stringify(UiMotion.badgeModel(repo, { streakDays: 3, starsChange: 250 }, "all"))),
    { streakDays: 3, starsChange: 250, hot: false },
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(UiMotion.badgeModel(repo, { streakDays: 3, starsChange: 250 }, "weekly"))),
    { streakDays: 3, starsChange: 250, hot: true },
  );
});

test("tooltip content has no viewport-specific formatter API", () => {
  assert.equal(UiMotion.mobileSummary, undefined);
  assert.equal(UiMotion.mobileTooltipHtml, undefined);
});

test("sidebar mode separates passive hover from modal activation", () => {
  assert.equal(typeof UiMotion.sidebarMode, "function");
  assert.equal(UiMotion.sidebarMode({ hoverCapable: true, trigger: "pointer" }), "hover");
  assert.equal(UiMotion.sidebarMode({ hoverCapable: true, trigger: "keyboard" }), "modal");
  assert.equal(UiMotion.sidebarMode({ hoverCapable: false, trigger: "pointer" }), "modal");
});

test("sidebar groups are a closed set and unknown values resolve to explore", () => {
  assert.deepEqual([...UiMotion.SIDEBAR_GROUPS], ["account", "explore", "history", "export"]);
  assert.equal(typeof UiMotion.resolveSidebarGroup, "function");
  for (const group of UiMotion.SIDEBAR_GROUPS) assert.equal(UiMotion.resolveSidebarGroup(group), group);
  for (const bad of [undefined, null, "", "Explore", "filters", 0, {}, ["explore"]]) {
    assert.equal(UiMotion.resolveSidebarGroup(bad), "explore", `${JSON.stringify(bad)} must fall back to explore`);
  }
  assert.throws(() => { UiMotion.SIDEBAR_GROUPS.push("extra"); }, /extensible/i);
});

test("hover close grace is a single exported 500 ms constant", () => {
  assert.equal(UiMotion.SIDEBAR_HOVER_CLOSE_DELAY_MS, 500);
});

test("extractCliCommand prefers repo.install_command and falls back to safe CLI lines in summary.usage", () => {
  assert.equal(
    UiMotion.extractCliCommand({ install_command: "npx acme-cli" }, { usage: "Run `npm install other`" }),
    "npx acme-cli",
  );
  assert.equal(
    UiMotion.extractCliCommand({}, { usage: "Install via `uvx mcp-server` or inspect output." }),
    "uvx mcp-server",
  );
  assert.equal(
    UiMotion.extractCliCommand({}, { usage: "First line\n$ cargo install blueprint-tool\nDone" }),
    "cargo install blueprint-tool",
  );
  assert.equal(
    UiMotion.extractCliCommand({}, { usage: "Visit `https://example.com` or call `myFn()`" }),
    null,
  );
  assert.equal(UiMotion.extractCliCommand({}, null), null);
});

test("formatInlineCode wraps backtick spans in <code> while HTML-escaping surrounding text", () => {
  assert.equal(
    UiMotion.formatInlineCode('Run `npm i <pkg>` & check "docs"'),
    "Run <code>npm i &lt;pkg&gt;</code> &amp; check &quot;docs&quot;",
  );
  assert.equal(UiMotion.formatInlineCode(""), "");
  assert.equal(UiMotion.formatInlineCode(null), "");
});

test("a pending upstream README variant updates only when it remains selected", async () => {
  const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
  const variantHandler = source.match(/async function showReadmeVariantInInspector[\s\S]*?async function loadReadmeIntoInspector/m)?.[0] || "";

  assert.ok(variantHandler, "showReadmeVariantInInspector must exist in src/app.js");
  assert.match(variantHandler, /readmeHtmlCache\.set\(cacheKey,\s*html\);/);
  assert.match(variantHandler, /if\(activeReadmeState===state&&state\.currentId===id&&\$\("readmeBody"\)===body\)body\.innerHTML=html/);
});
