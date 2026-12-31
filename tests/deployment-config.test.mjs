import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

const ROOT = new URL("..", import.meta.url);

function stripJsonc(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function parseCloudflareHeaders(text) {
  const rules = new Map();
  let currentPath = null;
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^\s/.test(rawLine)) {
      assert.ok(currentPath, `header line without path: ${rawLine}`);
      const colon = trimmed.indexOf(":");
      assert.ok(colon > 0, `invalid header line: ${rawLine}`);
      const name = trimmed.slice(0, colon).trim().toLowerCase();
      const value = trimmed.slice(colon + 1).trim();
      assert.ok(value.length > 0, `empty header value for ${name}`);
      rules.get(currentPath).set(name, value);
    } else {
      assert.ok(trimmed.startsWith("/"), `path rule must start with '/': ${trimmed}`);
      currentPath = trimmed;
      if (!rules.has(currentPath)) rules.set(currentPath, new Map());
    }
  }
  return rules;
}

test("docs/deployment-comparison.md exists and covers all required R5 services and constraints", async () => {
  const docUrl = new URL("docs/deployment-comparison.md", ROOT);
  assert.equal(existsSync(docUrl), true, "docs/deployment-comparison.md must exist");
  const content = await readFile(docUrl, "utf8");
  assert.ok(content.length > 2000, "comparison document must be substantive");

  for (const requiredTerm of [
    "GitHub Pages",
    "GitHub Actions",
    "Cloudflare Workers",
    "Static Assets",
    "Cloudflare Pages",
    "Cloudflare D1",
    "Cloudflare R2",
    "Cron Triggers",
    "*.workers.dev",
    "*.pages.dev",
    "1 GB",
    "100 GB",
    "20,000",
    "25 MiB",
    "100,000",
    "10 ms",
    "50",
    "500",
    "5 GB",
    "10 GB",
    "Firebase",
    "authorizedDomains",
    "./dist-pages",
  ]) {
    assert.equal(content.includes(requiredTerm), true, `missing required comparison topic: ${requiredTerm}`);
  }
});

test("wrangler.jsonc is valid JSONC configured strictly for $0 Workers Static Assets", async () => {
  const wranglerUrl = new URL("wrangler.jsonc", ROOT);
  assert.equal(existsSync(wranglerUrl), true, "wrangler.jsonc must exist");
  const raw = await readFile(wranglerUrl, "utf8");
  const config = JSON.parse(stripJsonc(raw));

  assert.equal(config.name, "github-trending-daily");
  assert.match(config.compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(config.workers_dev, true);
  assert.ok(config.assets && typeof config.assets === "object");
  assert.equal(config.assets.directory, "./dist-pages");
  assert.notEqual(config.assets.directory, ".");
  assert.equal(config.assets.not_found_handling, "none");
  assert.equal(config.assets.html_handling, "auto-trailing-slash");

  for (const forbiddenKey of [
    "r2_buckets",
    "d1_databases",
    "kv_namespaces",
    "durable_objects",
    "queues",
    "vectorize",
    "hyperdrive",
    "ai",
    "routes",
    "route",
    "zone_id",
    "triggers",
  ]) {
    assert.equal(Object.hasOwn(config, forbiddenKey), false, `paid/unwanted binding or route must not be set: ${forbiddenKey}`);
  }
});

test("_headers defines valid Cloudflare cache and security rules for all public paths", async () => {
  const headersUrl = new URL("_headers", ROOT);
  assert.equal(existsSync(headersUrl), true, "_headers must exist");
  const raw = await readFile(headersUrl, "utf8");
  const rules = parseCloudflareHeaders(raw);

  for (const expectedPath of [
    "/",
    "/index.html",
    "/data/*",
    "/*.xml",
    "/llms*.txt",
    "/src/*",
    "/styles.css",
    "/og-image.png",
  ]) {
    assert.equal(rules.has(expectedPath), true, `_headers missing rule for ${expectedPath}`);
    const pathHeaders = rules.get(expectedPath);
    assert.ok(pathHeaders.has("cache-control"), `${expectedPath} must set Cache-Control`);
    assert.equal(pathHeaders.get("x-content-type-options"), "nosniff", `${expectedPath} must set X-Content-Type-Options: nosniff`);
    assert.equal(
      pathHeaders.get("referrer-policy"),
      "strict-origin-when-cross-origin",
      `${expectedPath} must set Referrer-Policy: strict-origin-when-cross-origin`,
    );
  }
});

test(".gitignore ignores dist-pages/ while keeping docs/deployment-comparison.md tracked", async () => {
  const gitignore = (await readFile(new URL(".gitignore", ROOT), "utf8")).replace(/\r\n/g, "\n");
  assert.match(gitignore, /^dist-pages\/$/m);
  assert.match(gitignore, /^!docs\/deployment-comparison\.md$/m);
  assert.match(gitignore, /^!docs\/screenshots\/$/m);
});
