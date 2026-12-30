import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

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

test("index.html has zero inline executable scripts, inline styles, style attributes, REPOS, or i18n-pending", () => {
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
  assert.match(html, /<!-- GENERATED:TRENDING-NOSCRIPT:START -->/);
  assert.match(html, /<!-- GENERATED:TRENDING-JSONLD:START -->/);
  assert.match(html, /<!-- GENERATED:TRENDING-DATE:START -->/);
  assert.match(html, /id="excludeDocs"/);
});

test("src/theme-init.js initializes theme and themeColorMeta before first paint", () => {
  const docEl = { dataset: {} };
  const meta = { content: "" };
  const context = {
    localStorage: { getItem: () => "dark" },
    matchMedia: () => ({ matches: false }),
    document: {
      documentElement: docEl,
      getElementById: id => (id === "themeColorMeta" ? meta : null),
    },
  };
  vm.runInNewContext(themeInitSource, context);
  assert.equal(docEl.dataset.theme, "dark");
  assert.equal(meta.content, "#282828");

  const contextOs = {
    localStorage: { getItem: () => null },
    matchMedia: () => ({ matches: false }),
    document: {
      documentElement: { dataset: {} },
      getElementById: id => (id === "themeColorMeta" ? meta : null),
    },
  };
  vm.runInNewContext(themeInitSource, contextOs);
  assert.equal(contextOs.document.documentElement.dataset.theme, "light");
  assert.equal(meta.content, "#f5f5f7");
});

test("src/app.js uses O(1) slug index lookup, debounced search, DOM option creation, and safe escaping", () => {
  assert.match(appSource, /repoIndexBySlug\s*=\s*new Map\(/);
  assert.doesNotMatch(appSource, /REPOS\.indexOf\(/);
  assert.match(appSource, /setTimeout\(\(\)\s*=>\s*\{\s*qDebounceTimer\s*=\s*null;\s*flushSearchInput\(\);?\s*\},\s*150\)/);
  assert.match(appSource, /document\.createElement\("option"\)/);
  assert.match(appSource, /option\.textContent\s*=\s*lang/);
  assert.doesNotMatch(appSource, /insertAdjacentHTML/);
  assert.match(appSource, /"'"\s*:\s*"&#39;"/);
  assert.match(appSource, /HEX_COLOR_RE\s*=\s*\/\^#\[0-9a-f\]\{6\}\$\/i/);
  assert.doesNotMatch(appSource, /<[^>]*\sstyle="/i);
  assert.match(appSource, /health-badge/);
  assert.match(appSource, /activityHealth\(/);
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
  assert.match(appSource, /rel\s*=\s*"noopener noreferrer"/);
  assert.match(appSource, /data\/readmes\//);
});

test("readme-ext-img handler prevents parent link navigation and avoids nested anchors", () => {
  const handlerMatch = appSource.match(/on\(readmeBody,"click",e=>\{[\s\S]*?\n\}\);/);
  assert.ok(handlerMatch, "readmeBody click handler must exist");
  const handler = handlerMatch[0];
  assert.match(handler, /e\.preventDefault\(\)/);
  assert.match(handler, /e\.stopPropagation\(\)/);
  assert.match(handler, /btn\.closest\("a"\)/);
  assert.match(handler, /insertAdjacentElement\("afterend",\s*a\)/);
  assert.match(handler, /btn\.remove\(\)/);
  assert.match(handler, /btn\.replaceWith\(a\)/);
  assert.match(handler, /readme-ext-img-link/);
});

test("loginBtn hover/focus prefetch does not display account.retry before click", () => {
  const start = appSource.indexOf("if(hasAcc){");
  const end = appSource.indexOf("setSidebarGroup(", start);
  const authSlice = appSource.slice(start, end);
  assert.match(authSlice, /const prep=\(fromClick=false\)=>/);
  assert.match(authSlice, /if\(fromClick\)setSyncMessage\("account\.retry","notice"\)/);
  assert.match(authSlice, /const prefetch=\(\)=>\{prep\(false\)\.catch\(\(\)=>\{\}\)\}/);
  assert.match(authSlice, /on\(loginBtn,"click",\(\)=>\{if\(pub\)return;.*prep\(true\)\.catch\(keepGuestMode\)\},\{once:true\}\)/);
});

test("M2 files contain zero commented-out dead code", async () => {
  const m2Files = [
    "../index.html",
    "../styles.css",
    "../src/theme-init.js",
    "../src/app.js",
    "../src/filters.js",
    "../src/i18n.js",
    "../src/ui-motion.js",
    "../src/star-history.js",
    "../src/favorites.js",
  ];
  for (const rel of m2Files) {
    const content = await readFile(new URL(rel, import.meta.url), "utf8");
    if (rel.endsWith(".css")) {
      assert.doesNotMatch(content, /\/\*/, `${rel} must contain no CSS comments`);
    } else if (rel.endsWith(".js")) {
      assert.doesNotMatch(content, /\/\*[\s\S]*?\*\//, `${rel} must contain no block comments`);
      assert.doesNotMatch(content, /^\s*\/\/.*$/m, `${rel} must contain no line comments`);
    }
  }
  assert.match(css, /\.filter-bar-row-5/);
  assert.match(css, /\.health-badge/);
  assert.match(css, /\.readme-ext-img/);
});
