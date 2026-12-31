import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { bundle } from "../scripts/build-ui-bundle.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const appSource = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
const themeInitSource = await readFile(new URL("../src/theme-init.js", import.meta.url), "utf8");

test("index.html enforces strict CSP without unsafe-inline or wasm-unsafe-eval in script-src", () => {
  const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(cspMatch, "CSP meta tag must exist");
  const csp = cspMatch[1];
  const scriptSrc = csp.match(/script-src\s+([^;]+)/)?.[1] || "";
  assert.ok(scriptSrc.includes("'self'"));
  assert.doesNotMatch(scriptSrc, /'unsafe-inline'|'wasm-unsafe-eval'/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.match(csp, /img-src 'self' data: https:\/\/raw\.githubusercontent\.com https:\/\/avatars\.githubusercontent\.com/);
  assert.doesNotMatch(csp, /https:\/\/api\.github\.com/);
});

test("index.html enforces Blueprint Workbench DOM, zero inline scripts/styles, and only generated markers", () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, body] of scripts) {
    if (/type="application\/ld\+json"/i.test(attrs)) continue;
    assert.match(attrs, /\bsrc="/, "every executable script must be external");
    assert.equal(body.trim(), "", "external script tags must have empty body");
  }
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle="/i);
  assert.doesNotMatch(html, /\bon(?:click|load|change|input|mouseover)=/i);
  assert.doesNotMatch(html, /const REPOS\s*=/);
  assert.doesNotMatch(html, /i18n-pending/);

  for (const id of ["workbenchShell", "cmdHeader", "lensSeg", "listPane", "inspectorPane", "paneResizer", "densityBtn", "searchClearBtn", "compareBadgeBtn", "excludeDocs"]) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html must include #${id}`);
  }
  assert.match(html, /<div class="pane-resizer" id="paneResizer" role="separator" aria-orientation="vertical"[^>]*data-i18n-aria-label="workspace\.resize" aria-valuemin="30" aria-valuemax="68" aria-valuenow="43" tabindex="0"><\/div>/);
  assert.match(html, /<kbd>c<\/kbd>[\s\S]*data-i18n="shortcuts\.copySlug"/);
  for (const legacyId of ["tipLayer", "filterSidebar", "navRail", "readmePanel"]) {
    assert.doesNotMatch(html, new RegExp(`id="${legacyId}"`), `index.html must not contain legacy #${legacyId}`);
  }
  assert.match(html, /<script type="module" src="src\/app\.bundle\.js"><\/script>/);

  for (const marker of ["TRENDING-NOSCRIPT", "TRENDING-JSONLD", "TRENDING-DATE"]) {
    const startTag = `<!-- GENERATED:${marker}:START -->`;
    const endTag = `<!-- GENERATED:${marker}:END -->`;
    assert.equal(html.split(startTag).length - 1, 1, `expected single ${startTag}`);
    assert.equal(html.split(endTag).length - 1, 1, `expected single ${endTag}`);
  }
  const withoutGeneratedMarkers = html.replace(
    /<!-- GENERATED:TRENDING-(?:NOSCRIPT|JSONLD|DATE):(?:START|END) -->/g,
    "",
  );
  assert.doesNotMatch(withoutGeneratedMarkers, /<!--|-->/, "index.html must have zero HTML comments outside GENERATED markers");
});

test("src/theme-init.js initializes Blueprint theme colors, lang, and i18nPending before first paint", () => {
  const docEl = { dataset: {} };
  const meta = { content: "" };
  const context = {
    localStorage: { getItem: key => (key === "gh-theme" ? "dark" : key === "github-trending-site-locale-v1" ? "ko" : null) },
    navigator: { languages: ["en-US"] },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1,
    document: {
      documentElement: docEl,
      getElementById: id => (id === "themeColorMeta" ? meta : null),
    },
  };
  vm.runInNewContext(themeInitSource, context);
  assert.equal(docEl.dataset.theme, "dark");
  assert.equal(meta.content, "#031427");
  assert.equal(docEl.lang, "ko");
  assert.equal(docEl.dataset.i18nPending, "1");

  const docElOs = { dataset: {} };
  const metaOs = { content: "" };
  const contextOs = {
    localStorage: { getItem: () => null },
    navigator: { languages: ["en-US"] },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1,
    document: {
      documentElement: docElOs,
      getElementById: id => (id === "themeColorMeta" ? metaOs : null),
    },
  };
  vm.runInNewContext(themeInitSource, contextOs);
  assert.equal(docElOs.dataset.theme, "light");
  assert.equal(metaOs.content, "#F8F9FF");
  assert.equal(docElOs.lang, "en");
  assert.equal(docElOs.dataset.i18nPending, undefined);
});

test("src/app.js uses O(1) slug index lookup, debounced search, DOM option creation, multiSignalHealth, and safe escaping", () => {
  assert.match(appSource, /repoIndexBySlug\s*=\s*new Map\(/);
  assert.doesNotMatch(appSource, /REPOS\.indexOf\(/);
  assert.match(appSource, /qDebounceTimer=setTimeout\(\(\)=>\{qDebounceTimer=null;flushSearchInput\(\)\},150\)/);
  assert.match(appSource, /document\.createElement\("option"\)/);
  assert.match(appSource, /option\.textContent=lang/);
  assert.doesNotMatch(appSource, /insertAdjacentHTML/);
  assert.match(appSource, /"'":"&#39;"/);
  assert.match(appSource, /HEX_COLOR_RE\s*=\s*\/\^#\[0-9a-f\]\{6\}\$\/i/);
  assert.doesNotMatch(appSource, /<[^>]*\sstyle="/i);
  assert.match(appSource, /row-health/);
  assert.match(appSource, /multiSignalHealth\(/);
});

test("src/app.js lazy-imports M3 modules, skips latest.json/membership-status.json, and wires .readme-ext-img", () => {
  assert.match(appSource, /fetch\("data\/catalog\.json"\)/);
  assert.doesNotMatch(appSource, /data\/latest\.json/);
  assert.doesNotMatch(appSource, /data\/membership-status\.json/);
  assert.doesNotMatch(appSource, /api\.github\.com/);
  assert.match(appSource, /import\("\.\/readme-markdown\.js"\)/);
  assert.match(appSource, /import\("\.\/export\.js"\)/);
  assert.match(appSource, /import\("\.\/firebase-client\.js"\)/);
  assert.match(appSource, /readme-ext-img/);
  assert.match(appSource, /rel="noopener noreferrer"/);
  assert.match(appSource, /data\/readmes\//);
});

test("readme-ext-img handler prevents parent link navigation and avoids nested anchors", () => {
  const start = appSource.indexOf('on(inspectorContent,"click",async e=>{');
  assert.ok(start >= 0, "inspectorContent click handler must exist");
  const end = appSource.indexOf('if(e.target.closest("#inspectorCloseBtn"))', start);
  assert.ok(end > start, "readme-ext-img branch must precede inspectorCloseBtn");
  const handler = appSource.slice(start, end);
  assert.match(handler, /e\.preventDefault\(\)/);
  assert.match(handler, /e\.stopPropagation\(\)/);
  assert.match(handler, /extBtn\.closest\("a"\)/);
  assert.match(handler, /insertAdjacentElement\("afterend",\s*a\)/);
  assert.match(handler, /extBtn\.remove\(\)/);
  assert.match(handler, /extBtn\.replaceWith\(a\)/);
  assert.match(handler, /readme-ext-img-link/);
});

test("loginBtn hover/focus prefetch prepares auth without displaying account.retry before click", () => {
  const start = appSource.indexOf("const prepAuth=");
  const end = appSource.indexOf("on(localeGroup,", start);
  const authSlice = appSource.slice(start, end);
  assert.match(authSlice, /const prefetchAuth=\(\)=>\{prepAuth\(\)\.catch\(\(\)=>\{\}\)\}/);
  assert.doesNotMatch(authSlice, /account\.retry/);
  assert.match(authSlice, /on\(loginBtn,"pointerenter",prefetchAuth,\{once:true\}\)/);
  assert.match(authSlice, /on\(loginBtn,"focus",prefetchAuth,\{once:true\}\)/);
  assert.match(authSlice, /on\(loginBtn,"click",async e=>\{/);
  assert.match(authSlice, /const r=await prepAuth\(\)/);
});

test("Blueprint Workbench CSS and all src/bundle JS files contain zero comments", async () => {
  const srcFiles = (await readdir(new URL("../src", import.meta.url)))
    .filter(name => name.endsWith(".js"))
    .sort()
    .map(name => `../src/${name}`);

  for (const rel of ["../styles.css", "../scripts/build-ui-bundle.mjs", ...srcFiles]) {
    const content = await readFile(new URL(rel, import.meta.url), "utf8");
    if (rel.endsWith(".css")) {
      assert.doesNotMatch(content, /\/\*/, `${rel} must contain no CSS comments`);
    } else {
      assert.doesNotMatch(content, /\/\*[\s\S]*?\*\//, `${rel} must contain no block comments`);
      assert.doesNotMatch(content, /^\s*\/\/.*$/m, `${rel} must contain no line comments`);
    }
  }

  for (const selector of [".cmd-header", ".workbench-shell", ".workspace", ".pane-resizer", ".density-btn", ".search-clear-btn", ".slug-copy-btn", ".dossier-card-goal", ".repo-row", ".inspector-pane", ".matrix-table", ".row-health", ".readme-ext-img"]) {
    assert.ok(css.includes(selector), `styles.css must define ${selector}`);
  }
  assert.match(css, /grid-template-columns:\s*clamp\(320px,\s*var\(--split-left,\s*43%\),\s*calc\(100% - 380px\)\)\s+8px\s+minmax\(360px,\s*1fr\)/);
  assert.match(css, /\.list-pane\[data-density="compact"\]/);
  assert.match(css, /body\.is-resizing/);
  assert.doesNotMatch(css, /body:has\(\.active-pills-bar:not\(\[hidden\]\)\)/);
});

test("src/app.js implements resizable split-pane, dynamic header height, density toggle, search clear, badge/tag caps, and slug copy", () => {
  assert.match(appSource, /SPLIT_RATIO_KEY="gi\.split\.ratio"/);
  assert.match(appSource, /DENSITY_KEY="gi\.density"/);
  assert.match(appSource, /SPLIT_DEFAULT=43,SPLIT_MIN=30,SPLIT_MAX=68/);
  assert.match(appSource, /function syncHeaderHeight\(\)/);
  assert.match(appSource, /new ResizeObserver\(\(\)=>syncHeaderHeight\(\)\)\.observe\(cmdHeader\)/);
  assert.match(appSource, /syncHeaderHeight\(\);\s*\n\}/);
  assert.match(appSource, /setPointerCapture\?\.\(e\.pointerId\)/);
  assert.match(appSource, /on\(paneResizer,"dblclick"/);
  assert.match(appSource, /ArrowLeft[\s\S]*ArrowRight[\s\S]*Home[\s\S]*End/);
  assert.match(appSource, /REPOS\.filter\(r=>matchesRepo\(r,\{excludeAi:true\}\)\)\.length/);
  assert.match(appSource, /statusBadges\.slice\(0,2\)/);
  assert.match(appSource, /tags\.slice\(0,2\)/);
  assert.doesNotMatch(appSource, /cli-empty-note/);
  assert.match(appSource, /searchClearBtn\.hidden=!filterState\.q/);
  assert.match(appSource, /id="copySlugBtn"/);
  assert.match(appSource, /if\(k==="c"&&selectedSlug\)\{e\.preventDefault\(\);void copyRepoSlug\(selectedSlug\);return\}/);
});

test("scripts/build-ui-bundle.mjs --check passes on repo bundle and rejects invalid CLI flags", () => {
  const ok = spawnSync(process.execPath, ["scripts/build-ui-bundle.mjs", "--check"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(ok.status, 0, `bundle --check failed: ${ok.stderr}`);
  assert.match(ok.stdout, /Bundle check passed: src\/app\.bundle\.js/);

  for (const args of [["--bogus"], ["--check", "extra"]]) {
    const bad = spawnSync(process.execPath, ["scripts/build-ui-bundle.mjs", ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(bad.status, 0, `expected non-zero exit for ${args.join(" ")}`);
    assert.match(bad.stderr, /Usage: node scripts\/build-ui-bundle\.mjs \[--check\]/);
  }
});

test("bundle({ entry, outFile, check: true }) detects missing, stale, and fresh bundles in isolation", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "ui-bundle-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const helper = join(tmp, "helper.js");
  const entry = join(tmp, "entry.js");
  const outFile = join(tmp, "app.bundle.js");
  await writeFile(helper, 'export const greet = name => `hi ${name}`;\n', "utf8");
  await writeFile(entry, 'import { greet } from "./helper.js";\nglobalThis.__out = greet("blueprint");\n', "utf8");

  await assert.rejects(
    () => bundle({ entry, outFile, check: true }),
    /Bundle missing or unreadable/,
  );

  await writeFile(outFile, "stale();\n", "utf8");
  await assert.rejects(
    () => bundle({ entry, outFile, check: true }),
    /Bundle out of sync with source/,
  );

  const built = await bundle({ entry, outFile });
  assert.equal(built.changed, true);

  const checked = await bundle({ entry, outFile, check: true });
  assert.equal(checked.changed, false);
  assert.equal(checked.bundleCode, built.bundleCode);
});
