import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as SiteI18n from "../src/i18n.js";

const page = await readFile(new URL("../index.html", import.meta.url), "utf8");
const appSource = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
const koreanReadme = await readFile(new URL("../README.ko.md", import.meta.url), "utf8");
const compatibilityReadme = await readFile(new URL("../README.en.md", import.meta.url), "utf8");

const MESSAGES = {};
for (const locale of SiteI18n.SUPPORTED_LOCALES) {
  MESSAGES[locale] = JSON.parse(await readFile(new URL(`../data/i18n/${locale}.json`, import.meta.url), "utf8"));
}

test("site shell supports the exact five approved locales with complete message keys", () => {
  assert.deepEqual([...SiteI18n.SUPPORTED_LOCALES], ["en", "ko", "zh-CN", "es", "ja"]);
  const englishKeys = Object.keys(MESSAGES.en).sort();
  assert.ok(englishKeys.length >= 60);
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    assert.deepEqual(Object.keys(MESSAGES[locale]).sort(), englishKeys, `${locale} must not fall back key-by-key`);
    assert.equal(typeof MESSAGES[locale]["tooltip.unavailable"], "string");
    assert.ok(MESSAGES[locale]["tooltip.unavailable"].trim().length > 0);
  }
});

test("every rail group, shortcut hint, health badge, excludeDocs, auth/sync, and loading message exists in all five locales", () => {
  const required = [
    "nav.account", "nav.history", "nav.export",
    "nav.ariaAccount", "nav.ariaExplore", "nav.ariaHistory", "nav.ariaExport",
    "nav.titleAccount", "nav.titleExplore", "nav.titleHistory", "nav.titleExport",
    "nav.groups", "filter.copyLink", "filter.compact", "filter.comfortable",
    "workspace.resize", "search.clear", "tooltip.heldRetry",
    "account.retry",
    "filter.removePill", "filter.conflictExcludeAi", "filter.conflictAiField",
    "tooltip.close", "tooltip.loading",
    "field.excludeDocs", "health.active", "health.recent", "health.stale", "health.unknown", "health.badgeTitle",
    "account.signingIn", "account.openingPopup", "account.modeGoogle", "account.modeBrowser",
    "account.err.popupBlocked", "account.err.popupClosed", "account.err.cancelledPopup",
    "account.err.network", "account.err.unauthorizedDomain", "account.err.internal", "account.err.generic",
    "account.initError", "account.securityError", "account.persistenceError", "account.syncStartError", "account.logoutError",
    "sync.stopError", "sync.invalidData", "sync.interrupted", "sync.startFailed",
    "sync.readCacheFallback", "sync.saveReverted", "sync.syncReverted",
    "readme.externalImageBlocked", "readme.loadExternalImage",
    "history.title", "history.explanation", "history.observedSince",
    "history.waiting", "history.singleObservation",
    "history.ariaSummary", "history.ariaSpanDay", "history.ariaSpanDays",
    "footer.subscribe", "footer.feedCurrent", "footer.feedChanges",
    "shortcuts.label", "shortcuts.open", "shortcuts.title", "shortcuts.close",
    "shortcuts.search", "shortcuts.explore", "shortcuts.account", "shortcuts.history",
    "shortcuts.export", "shortcuts.delete", "shortcuts.escape", "shortcuts.help",
    "shortcuts.nextRepo", "shortcuts.prevRepo", "shortcuts.pin", "shortcuts.favorite", "shortcuts.readme", "shortcuts.copySlug",
    "shortcuts.disable", "shortcuts.disableNote",
    "header.updated", "header.nextIn", "header.sync", "header.export", "header.searchPlaceholder",
    "header.presets", "header.hiddenBtn", "header.triageMode",
    "pulse.repos", "pulse.newEntries", "pulse.nonAi", "pulse.topGain", "pulse.ranked", "pulse.pinnedCount",
    "lens.label", "lens.goal", "lens.fit", "lens.cons", "lens.cli", "lens.cliUnavailable",
    "inspector.tabSummary", "inspector.tabReadme", "inspector.pin", "inspector.unpin", "inspector.pinLimit",
    "inspector.copyCli", "inspector.copiedCli", "inspector.copySlug", "inspector.copiedSlug", "inspector.noCli", "inspector.hide",
    "inspector.trajectoryTitle", "inspector.trajectoryAvg", "inspector.trajectoryPeak", "inspector.trajectorySpan",
    "inspector.noLicense", "inspector.noRelease", "inspector.docsList", "inspector.healthScore",
    "matrix.title", "matrix.pinnedBadge", "matrix.clearPins", "matrix.export", "matrix.dimension",
    "matrix.cli", "matrix.goal", "matrix.pros", "matrix.cons", "matrix.fit",
    "matrix.releaseLicense", "matrix.trajectory", "matrix.compareBtn", "matrix.backToSingle", "matrix.exported",
    "exits.empty",
    "visit.heading", "visit.newSince", "visit.noneSince", "visit.badge", "visit.badgeTitle",
    "preset.title", "preset.note", "preset.nameLabel", "preset.namePlaceholder", "preset.save",
    "preset.apply", "preset.delete", "preset.empty", "preset.saved", "preset.deleted",
    "preset.limit", "preset.nameRequired", "preset.saveError",
    "export.favoritesHint", "export.favoritesSwitch",
  ];
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    for (const key of required) {
      const value = MESSAGES[locale][key];
      assert.equal(typeof value, "string", `${locale} is missing ${key}`);
      assert.ok(value.trim().length > 0, `${locale} ${key} must not be blank`);
    }
    assert.equal(MESSAGES[locale]["filter.statusPrompt"], "", `${locale} filter.statusPrompt must be the empty prompt`);
    const instance = SiteI18n.createI18n({
      document: null,
      storage: null,
      navigator: { languages: [locale] },
      initialMessages: MESSAGES,
    });
    assert.equal(instance.t("filter.statusPrompt"), "", `${locale} must render the empty prompt, not the key`);
    assert.doesNotMatch(MESSAGES[locale]["nav.open"], /Explore|탐색|探索|Explorar/, `${locale} nav.open must be group-neutral`);
  }
  for (const [key, hint] of [["nav.titleAccount", "(a)"], ["nav.titleExplore", "(e)"], ["nav.titleHistory", "(h)"], ["nav.titleExport", "(x)"]]) {
    for (const locale of SiteI18n.SUPPORTED_LOCALES) {
      assert.ok(MESSAGES[locale][key].endsWith(hint), `${locale} ${key} must end with the ${hint} shortcut hint`);
    }
  }
});

test("createI18n fetches active locale JSON lazily and caches without blocking", async () => {
  const fetched = [];
  const i18n = SiteI18n.createI18n({
    document: null,
    storage: null,
    navigator: { languages: ["ko-KR"] },
    fetchImpl: async url => {
      fetched.push(url);
      return { ok: true, json: async () => MESSAGES.ko };
    },
  });
  await i18n.ready;
  assert.deepEqual(fetched, ["data/i18n/ko.json"]);
  assert.equal(i18n.locale, "ko");
  assert.equal(i18n.t("field.excludeDocs"), MESSAGES.ko["field.excludeDocs"]);
  await i18n.setLocale("ko");
  assert.deepEqual(fetched, ["data/i18n/ko.json"]);
});

test("the help button's accessible name contains its visible label in every locale", () => {
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    const label = MESSAGES[locale]["shortcuts.label"];
    const name = MESSAGES[locale]["shortcuts.open"];
    assert.ok(name.startsWith(label), `${locale}: "${name}" must start with the visible label "${label}"`);
    assert.ok(name.endsWith("(?)"), `${locale} shortcuts.open must end with the (?) hint`);
  }
});

test("locale resolution prefers a saved choice, then browser language, then English", () => {
  const storage = value => ({ getItem() { return value; } });
  assert.equal(SiteI18n.resolveLocale(storage("es"), { languages: ["ko-KR"] }), "es");
  assert.equal(SiteI18n.resolveLocale(storage(null), { languages: ["fr-FR", "zh-TW", "ja-JP"] }), "zh-CN");
  assert.equal(SiteI18n.resolveLocale(storage(null), { language: "ko-KR" }), "ko");
  assert.equal(SiteI18n.resolveLocale(storage(null), { languages: ["fr-FR"] }), "en");
  assert.equal(SiteI18n.normalizeLocale("es-MX"), "es");
  assert.equal(SiteI18n.normalizeLocale("zh-Hant"), "zh-CN");
  assert.equal(SiteI18n.normalizeLocale("de"), null);
});

test("the checked-in page is English-first and exposes persisted site-language controls", () => {
  assert.match(page, /<html lang="en">/);
  assert.match(page, /<script src="src\/theme-init\.js"><\/script>/);
  assert.match(page, /<link rel="stylesheet" href="styles\.css">/);
  assert.match(page, /<script type="module" src="src\/app\.bundle\.js"><\/script>/);
  assert.match(page, /<select id="siteLocale" hidden aria-hidden="true" tabindex="-1">/);
  assert.deepEqual([...page.matchAll(/<option value="(en|ko|zh-CN|es|ja)"/g)].map(match => match[1]), ["en", "ko", "zh-CN", "es", "ja"]);
  assert.match(page, /id="localeGroup"[^>]*aria-label="Site language"/);
  assert.deepEqual([...page.matchAll(/data-locale="(en|ko|zh-CN|es|ja)"/g)].map(match => match[1]), ["en", "ko", "zh-CN", "es", "ja"]);
  assert.match(appSource, /createI18n\(/);
  assert.match(appSource, /on\(\$\("siteLocale"\),"change"|siteLocale.*addEventListener\("change"/);
  assert.match(appSource, /site-locale-change/);
});

test("the product name is GITHUB INSIGHT in every locale", () => {
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    assert.equal(MESSAGES[locale]["document.title"], "GITHUB INSIGHT", locale);
    assert.ok(MESSAGES[locale]["feed.current"].startsWith("GITHUB INSIGHT:"), locale);
    assert.ok(MESSAGES[locale]["feed.changes"].startsWith("GITHUB INSIGHT:"), locale);
  }
});

test("repository documentation is English-first with a complete Korean counterpart", () => {
  assert.match(readme, /^# GITHUB INSIGHT\r?\n\r?\n\[한국어\]\(README\.ko\.md\)/);
  assert.match(readme, /desktop-1440\.png/);
  assert.match(readme, /mobile-sidebar-390\.png/);
  assert.match(readme, /README variants from upstream only/);
  assert.match(koreanReadme, /^# GITHUB INSIGHT\r?\n\r?\n\[English\]\(README\.md\)/);
  assert.match(koreanReadme, /상류 저장소 README 언어판만 표시/);
  assert.match(koreanReadme, /하루치 곡선이 쌓이는 고정 시간을 보장하지 않습니다/);
  assert.match(compatibilityReadme, /canonical English documentation is now \[README\.md\]\(README\.md\)/);
  for (const [document, headings] of [
    [readme, ["## 🗺️ Planned features", "## 📝 Requesting a feature"]],
    [koreanReadme, ["## 🗺️ 예정된 기능", "## 📝 기능 요청"]],
  ]) {
    for (const heading of headings) assert.ok(document.includes(heading), `${heading} must exist`);
  }
  for (const document of [readme, koreanReadme]) {
    for (const token of ["Login", "Explore", "History", "Export", "`/`", "`e`", "`a`", "`h`", "`x`", "held"]) {
      assert.ok(document.includes(token), `${token} must be documented`);
    }
  }
});

test("both READMEs list the shortcut help, presets, compact mode, and new-since-last-visit", () => {
  for (const [document, tokens] of [
    [readme, ["`?` opens a keyboard-shortcut", "saved filter presets", "compact list mode", "new since your last visit"]],
    [koreanReadme, ["`?` 키로 단축키", "저장한 필터 프리셋", "간단히 보기", "지난 방문 이후 새로 올라온"]],
  ]) {
    for (const token of tokens) assert.ok(document.includes(token), `${token} must be documented`);
  }
  assert.match(readme, /desktop-1440\.png/);
  assert.match(readme, /mobile-sidebar-390\.png/);
});

test("the account rail button satisfies Label in Name in every locale", () => {
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    const visible = MESSAGES[locale]["nav.account"];
    const accessible = MESSAGES[locale]["nav.ariaAccount"];
    assert.ok(accessible.startsWith(visible), `${locale}: "${accessible}" must start with the visible label "${visible}"`);
  }
});

test("favourite button labels carry the repository name in every locale", () => {
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    for (const key of ["repo.favoriteAdd", "repo.favoriteRemove"]) {
      assert.ok(MESSAGES[locale][key].includes("{name}"), `${locale} ${key} must interpolate {name}`);
    }
    assert.equal(typeof MESSAGES[locale]["skip.main"], "string");
    assert.ok(MESSAGES[locale]["skip.main"].trim().length > 0);
  }
});

test("the new-since-last-visit heading interpolates its count and date in every locale", () => {
  for (const locale of SiteI18n.SUPPORTED_LOCALES) {
    assert.ok(MESSAGES[locale]["visit.newSince"].includes("{count}"), `${locale} visit.newSince needs {count}`);
    assert.ok(MESSAGES[locale]["visit.newSince"].includes("{date}"), `${locale} visit.newSince needs {date}`);
    assert.ok(MESSAGES[locale]["visit.noneSince"].includes("{date}"), `${locale} visit.noneSince needs {date}`);
    assert.equal(MESSAGES[locale]["visit.noneSince"].includes("{count}"), false, `${locale} visit.noneSince must not need {count}`);
  }
});
