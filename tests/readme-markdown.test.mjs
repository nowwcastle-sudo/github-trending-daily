import assert from "node:assert/strict";
import test from "node:test";
import {
  ReadmeMarkdown,
  encodeReadmePath,
  escapeText,
  renderMarkdown,
  resolveUrl,
} from "../src/readme-markdown.js";

const source = {
  repositoryUrl: "https://github.com/owner/repo",
  blobSha: "a".repeat(40),
  commitSha: "b".repeat(40),
};

test("raw HTML and dangerous URL schemes never become executable", () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)>\n[x](javascript:alert(1))', source);
  assert.doesNotMatch(html, /<img|href=["']javascript:/i);
  assert.match(html, /&lt;img/);
});

test("code, headings, lists and safe relative links preserve content", () => {
  const html = renderMarkdown('# 제목\n- 항목\n`<script>`\n[문서](docs/a.md)', source);
  assert.match(html, /<h1>제목<\/h1>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /github\.com\/owner\/repo\/blob\/b{40}\/docs\/a\.md/);
  assert.doesNotMatch(html, /blob\/a{40}/);
});

test("escaped raw HTML and code preserve their exact text", () => {
  const html = renderMarkdown('`<button onclick="save()">`\n\n```html\n<button onclick="save()">\n```', source);
  assert.match(html, /&lt;button onclick=&quot;save\(\)&quot;&gt;/);
  assert.match(html, /<pre><code>&lt;button onclick=&quot;save\(\)&quot;&gt;<\/code><\/pre>/);
});

test("safe relative images use immutable raw-content URLs", () => {
  const html = renderMarkdown('![로고](docs/logo.png)', source);
  assert.match(html, /<img src="https:\/\/raw\.githubusercontent\.com\/owner\/repo\/b{40}\/docs\/logo\.png" alt="로고">/);
  assert.doesNotMatch(html, /repo\/a{40}\/docs\/logo\.png/);
});

test("raw HTML is neutralized without changing escaped code", () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)>\n`<button onclick="save()">`', source);
  assert.doesNotMatch(html, /<img/i);
  assert.match(html, /<code>&lt;button onclick=&quot;save\(\)&quot;&gt;<\/code>/);
});

test("raw HTML stays inert without incomplete multi-pass attribute filtering", () => {
  const html = renderMarkdown('<img src=x ononerror="alert(1)">', source);
  assert.doesNotMatch(html, /<img/i);
  assert.match(html, /&lt;img src=x ononerror=&quot;alert\(1\)&quot;&gt;/);
});

test("relative URLs fail closed without a valid commit SHA", () => {
  for (const commitSha of ["invalid", undefined]) {
    const html = renderMarkdown('[문서](docs/a.md)\n![로고](docs/logo.png)', { ...source, commitSha });
    assert.doesNotMatch(html, /<a |<img /);
    assert.match(html, /문서/);
    assert.match(html, /로고/);
  }
});

test("nested badge links render anchor and inner image cleanly without mangling brackets", () => {
  const allowlisted = renderMarkdown(
    "[![Build](https://raw.githubusercontent.com/owner/repo/main/badge.svg)](https://github.com/owner/repo/actions)",
    source,
  );
  assert.equal(
    allowlisted,
    '<p><a href="https://github.com/owner/repo/actions" target="_blank" rel="noopener noreferrer"><img src="https://raw.githubusercontent.com/owner/repo/main/badge.svg" alt="Build"></a></p>',
  );

  const relativeBadge = renderMarkdown(
    "[![Logo](docs/badge.svg)](docs/guide.md)",
    source,
  );
  assert.match(relativeBadge, /^<p><a href="https:\/\/github\.com\/owner\/repo\/blob\/b{40}\/docs\/guide\.md"><img src="https:\/\/raw\.githubusercontent\.com\/owner\/repo\/b{40}\/docs\/badge\.svg" alt="Logo"><\/a><\/p>$/);

  const thirdPartyBadge = renderMarkdown(
    "[![Coverage](https://img.shields.io/badge/cov-100%25-brightgreen)](https://ci.example.com/report)",
    source,
  );
  assert.match(thirdPartyBadge, /^<p><a href="https:\/\/ci\.example\.com\/report" target="_blank" rel="noopener noreferrer"><button type="button" class="readme-ext-img" data-ext-img="https:\/\/img\.shields\.io\/badge\/cov-100%25-brightgreen" data-ext-alt="Coverage">.*img\.shields\.io.*<\/button><\/a><\/p>$/);
  assert.doesNotMatch(thirdPartyBadge, /<img /);
});

test("URLs with balanced parentheses parse intact", () => {
  const html = renderMarkdown(
    '[Foo (bar)](https://en.wikipedia.org/wiki/Foo_(bar)) and [Docs](https://en.wikipedia.org/wiki/Baz_(qux) "Title (1)")',
    source,
  );
  assert.match(html, /href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"/);
  assert.match(html, />Foo \(bar\)<\/a>/);
  assert.match(html, /href="https:\/\/en\.wikipedia\.org\/wiki\/Baz_\(qux\)"/);
});

test("external image IP-tracking protection allowlists only GitHub raw/avatar HTTPS hosts", () => {
  const avatarHtml = renderMarkdown("![Avatar](https://avatars.githubusercontent.com/u/1?v=4)", source);
  assert.match(avatarHtml, /<img src="https:\/\/avatars\.githubusercontent\.com\/u\/1\?v=4" alt="Avatar">/);

  const trackerHtml = renderMarkdown("![Pixel](https://tracker.evil.example/p.png?uid=1)", {
    ...source,
    t: (key, params) => (key === "readme.loadExternalImage" ? `Load ${params.host}` : key),
  });
  assert.doesNotMatch(trackerHtml, /<img /i);
  assert.equal(
    trackerHtml,
    '<p><button type="button" class="readme-ext-img" data-ext-img="https://tracker.evil.example/p.png?uid=1" data-ext-alt="Pixel">Load tracker.evil.example</button></p>',
  );

  const insecureRaw = renderMarkdown("![Http](http://raw.githubusercontent.com/owner/repo/main/a.png)", source);
  assert.doesNotMatch(insecureRaw, /<img /i);
  assert.match(insecureRaw, /<button type="button" class="readme-ext-img"/);
});

test("exported helpers escape text, encode paths safely, and resolve URLs", () => {
  assert.equal(escapeText(`<a href="x" title='y'>&`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;");
  assert.equal(encodeReadmePath("docs/README ja.md"), "docs/README%20ja.md");
  assert.equal(encodeReadmePath("../secret.md"), "");
  assert.equal(encodeReadmePath("/etc/passwd"), "");
  assert.equal(resolveUrl("javascript:alert(1)", source), null);
  assert.equal(resolveUrl("//evil.example/a.js", source), null);
  assert.equal(resolveUrl("docs/a.md", "https://github.com/owner/repo/blob/main/")?.href, "https://github.com/owner/repo/blob/main/docs/a.md");
  assert.equal(ReadmeMarkdown.render("# Hi", source), "<h1>Hi</h1>");
});
