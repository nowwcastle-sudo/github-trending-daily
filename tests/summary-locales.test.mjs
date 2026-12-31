import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { SUPPORTED_LOCALES } from "../src/i18n.js";

const catalog = JSON.parse(await readFile(new URL("../data/catalog.json", import.meta.url), "utf8"));
const appSource = await readFile(new URL("../src/app.js", import.meta.url), "utf8");

const SUMMARY_BUNDLES = {};
for (const locale of SUPPORTED_LOCALES) {
  SUMMARY_BUNDLES[locale] = JSON.parse(await readFile(new URL(`../data/summaries/${locale}.json`, import.meta.url), "utf8"));
}

test("all 5 locale summary bundles exist and align with catalog repositories", () => {
  for (const locale of SUPPORTED_LOCALES) {
    const bundle = SUMMARY_BUNDLES[locale];
    assert.equal(bundle.version, 1);
    assert.equal(bundle.locale, locale);
    assert.equal(typeof bundle.summaries, "object");
    for (const repo of catalog.repos) {
      if (repo.summary_status === "held") continue;
      const entry = bundle.summaries[repo.slug];
      assert.ok(entry, `${locale} missing summary for ${repo.slug}`);
      for (const field of ["goal", "usage", "pros", "cons", "fit"]) {
        assert.equal(typeof entry[field], "string", `${locale} ${repo.slug} ${field}`);
        assert.ok(entry[field].trim().length > 0, `${locale} ${repo.slug} ${field} must be non-empty`);
      }
    }
  }
});

test("app loads only the active locale summary lazily, shows loading state, and fails closed without English fallback", () => {
  assert.match(appSource, /fetch\(`data\/summaries\/\$\{target\}\.json`\)/);
  assert.match(appSource, /summariesState\.get\(locale\)\s*===\s*"loading"/);
  assert.match(appSource, /tooltip\.loading/);
  assert.match(appSource, /tooltip\.unavailable/);
  assert.match(appSource, /if\(target===siteI18n\.locale&&REPOS\.length\)\{render\(\{animate:false\}\)\}/);
  assert.doesNotMatch(appSource, /summariesByLocale\.get\("en"\)/, "must never fall back silently to English summaries");
});

test("summary bundles contain distinct localized text across locales", () => {
  const firstSlug = catalog.repos[0].slug;
  const goals = new Set(SUPPORTED_LOCALES.map(locale => SUMMARY_BUNDLES[locale].summaries[firstSlug].goal));
  assert.equal(goals.size, SUPPORTED_LOCALES.length);
  assert.match(SUMMARY_BUNDLES.ko.summaries[firstSlug].goal, /[가-힣]/);
  assert.match(SUMMARY_BUNDLES.ja.summaries[firstSlug].goal, /[\u3040-\u30ff\u4e00-\u9faf]/);
  assert.match(SUMMARY_BUNDLES["zh-CN"].summaries[firstSlug].goal, /[\u4e00-\u9fff]/);
});
