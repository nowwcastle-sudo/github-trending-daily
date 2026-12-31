import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  EXCLUDED_INTERNAL_PATHS,
  MAX_DEPLOYMENT_FILES,
  REQUIRED_PUBLIC_SRC_MODULES,
  STATIC_PUBLIC_PATHS,
  buildPagesArtifact,
  collectPublicArtifactPaths,
  inspectProductionState,
  validateCatalogDocument,
  validateDeploymentManifest,
} from "../scripts/build-pages-artifact.mjs";
import { probeArtifactDirectory, validateChangesAtom, validateCurrentAtom } from "../scripts/probe-production.mjs";

const sourceSha = "a".repeat(40);
const snapshotId = "20260826100700-0123456789abcdef";
const generatedAt = "2026-08-26T10:07:00.000Z";
const statsDate = "2026-08-26";
const locales = ["en", "ko", "zh-CN", "es", "ja"];

function makeCatalog(repoCount = 2) {
  const repos = [];
  for (let i = 0; i < repoCount; i += 1) {
    repos.push({
      slug: `owner/repo-${i}`,
      name: `owner / repo-${i}`,
      desc: `Repository ${i}`,
      lang: "JavaScript",
      color: "#f1e05a",
      topics: ["testing"],
      stars: 100 + i,
      forks: 10,
      issues: 1,
      contributors: 3,
      pushed_at: "2026-08-25",
      latest_release: null,
      rank_daily: i + 1,
      rank_weekly: null,
      rank_monthly: null,
      stars_daily: 20,
      stars_weekly: null,
      stars_monthly: null,
      tag_rule_version: 2,
      field_tags: ["dev-tools"],
      form_tags: ["cli"],
      is_docs_list: false,
      summary_status: "verified",
      membership_status: "stayed",
      signal: null,
    });
  }
  return { version: 1, snapshotId, generatedAt, statsDate, exited: [], repos };
}

function makeAtomFeed(catalog) {
  const entries = catalog.repos.map(repo => `  <entry>
    <id>https://github.com/${repo.slug.toLowerCase()}</id>
    <title>${repo.slug}</title>
    <updated>${catalog.generatedAt}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/${repo.slug}" />
    <summary type="text">${repo.desc}</summary>
  </entry>`).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://nowwcastle-sudo.github.io/github-trending-daily/feed.xml</id>
  <title>GITHUB INSIGHT — Current repositories</title>
  <updated>${catalog.generatedAt}</updated>
  <category scheme="https://nowwcastle-sudo.github.io/github-trending-daily/snapshot" term="${catalog.snapshotId}" />
  <category scheme="https://nowwcastle-sudo.github.io/github-trending-daily/stats-date" term="${catalog.statsDate}" />
  <link rel="self" type="application/atom+xml" href="https://nowwcastle-sudo.github.io/github-trending-daily/feed.xml" />
  <link rel="alternate" type="text/html" href="https://nowwcastle-sudo.github.io/github-trending-daily/" />
${entries}
</feed>
`;
}

function makeChangesFeed(catalog) {
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://nowwcastle-sudo.github.io/github-trending-daily/changes.xml</id>
  <title>GITHUB INSIGHT — New and re-entered repositories</title>
  <updated>${catalog.generatedAt}</updated>
  <category scheme="https://nowwcastle-sudo.github.io/github-trending-daily/snapshot" term="${catalog.snapshotId}" />
  <category scheme="https://nowwcastle-sudo.github.io/github-trending-daily/stats-date" term="${catalog.statsDate}" />
  <link rel="self" type="application/atom+xml" href="https://nowwcastle-sudo.github.io/github-trending-daily/changes.xml" />
  <link rel="alternate" type="text/html" href="https://nowwcastle-sudo.github.io/github-trending-daily/" />
</feed>
`;
}

async function createSourceTree(root, repoCount = 2) {
  const catalog = makeCatalog(repoCount);
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "data", "i18n"), { recursive: true });
  await mkdir(join(root, "data", "summaries"), { recursive: true });
  await mkdir(join(root, "data", "readmes"), { recursive: true });

  await writeFile(join(root, "index.html"), [
    "<!doctype html><html><head>",
    '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'">',
    '<script src="src/theme-init.js"></script>',
    '<link rel="stylesheet" href="styles.css">',
    "</head><body>",
    "<!-- GENERATED:TRENDING-NOSCRIPT:START -->",
    "<!-- GENERATED:TRENDING-NOSCRIPT:END -->",
    "<!-- GENERATED:TRENDING-JSONLD:START -->",
    "<!-- GENERATED:TRENDING-JSONLD:END -->",
    "<!-- GENERATED:TRENDING-DATE:START -->",
    "<!-- GENERATED:TRENDING-DATE:END -->",
    '<script type="module" src="src/app.bundle.js"></script>',
    "</body></html>",
  ].join("\n"));
  await writeFile(join(root, "styles.css"), "body{margin:0}\n");
  await writeFile(join(root, "firebase-config.json"), "{}\n");
  await writeFile(join(root, "robots.txt"), "User-agent: *\nAllow: /\nSitemap: https://nowwcastle-sudo.github.io/github-trending-daily/sitemap.xml\n");
  await writeFile(join(root, "sitemap.xml"), '<?xml version="1.0" encoding="utf-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>\n');
  await writeFile(join(root, "llms.txt"), "# GITHUB INSIGHT\n\n> Summary\n");
  await writeFile(join(root, "llms-full.txt"), "# GITHUB INSIGHT — Full Trending Catalog\n");
  await writeFile(join(root, "og-image.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]));
  for (const modPath of REQUIRED_PUBLIC_SRC_MODULES) {
    await writeFile(join(root, ...modPath.split("/")), "export {};\n");
  }
  await writeFile(join(root, "star-history.json"), JSON.stringify({ version: 2, generatedAt, repositories: [] }));
  await writeFile(join(root, "feed.xml"), makeAtomFeed(catalog));
  await writeFile(join(root, "changes.xml"), makeChangesFeed(catalog));
  await writeFile(join(root, "data", "catalog.json"), JSON.stringify(catalog));
  await writeFile(join(root, "data", "latest.json"), JSON.stringify({
    snapshotId,
    generatedAt,
    statsDate,
    count: catalog.repos.length,
    repos: catalog.repos.map(r => ({ slug: r.slug })),
  }));
  for (const internal of EXCLUDED_INTERNAL_PATHS) {
    await writeFile(join(root, ...internal.split("/")), JSON.stringify({ secret: "internal" }));
  }
  for (const locale of locales) {
    await writeFile(join(root, "data", "i18n", `${locale}.json`), JSON.stringify({ "nav.title": "GITHUB INSIGHT" }));
    await writeFile(join(root, "data", "summaries", `${locale}.json`), JSON.stringify({
      version: 1,
      locale,
      generatedAt,
      summaries: Object.fromEntries(catalog.repos.map(r => [r.slug, { goal: "g", usage: "u", pros: "p", cons: "c", fit: "f" }])),
    }));
  }
  for (const repo of catalog.repos) {
    await writeFile(join(root, "data", "readmes", `${repo.slug.replace("/", "__")}.json`), JSON.stringify({
      slug: repo.slug,
      defaultBranchHeadSha: "b".repeat(40),
      canonical: { locale: null, path: "README.md", blobSha: "c".repeat(40), contentSha256: "d".repeat(64), markdown: "# Hello" },
      variants: [],
    }));
  }
  return catalog;
}

test("current and change Atom validators check GITHUB INSIGHT headers and entry shapes", () => {
  const catalog = makeCatalog(1);
  assert.equal(validateCurrentAtom(makeAtomFeed(catalog), catalog).length, 1);
  assert.equal(validateChangesAtom(makeChangesFeed(catalog), catalog).length, 0);
});

test("validateDeploymentManifest raises cap to 250 and rejects internal paths", () => {
  assert.equal(MAX_DEPLOYMENT_FILES, 250);
  const files150 = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`data/readmes/org__repo-${i}.json`, "b".repeat(64)]));
  assert.doesNotThrow(() => validateDeploymentManifest({ version: 1, sourceSha, snapshotId, files: files150 }));
  const files251 = Object.fromEntries(Array.from({ length: 251 }, (_, i) => [`data/readmes/org__repo-${i}.json`, "b".repeat(64)]));
  assert.throws(() => validateDeploymentManifest({ version: 1, sourceSha, snapshotId, files: files251 }), /invalid deployment manifest/);
  assert.throws(() => validateDeploymentManifest({
    version: 1,
    sourceSha,
    snapshotId,
    files: { "data/enrichment-cache.json": "b".repeat(64) },
  }), /excluded internal path/);
});

test("validateCatalogDocument rejects detail, summary, summaries, and readme SHAs", () => {
  const catalog = makeCatalog(1);
  assert.doesNotThrow(() => validateCatalogDocument(catalog));
  for (const field of ["detail", "summary", "summaries", "readme_path", "readme_blob_sha", "readme_content_sha256"]) {
    const mutated = structuredClone(catalog);
    mutated.repos[0][field] = "x";
    assert.throws(() => validateCatalogDocument(mutated), /prohibited bloat fields/);
  }
});

test("buildPagesArtifact uses public allowlist, excludes internal state, and passes probeArtifactDirectory", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "pages-pub-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const sourceRoot = join(tmp, "source");
  const outDir = join(tmp, "artifact");
  const catalog = await createSourceTree(sourceRoot, 3);

  const allowlist = await collectPublicArtifactPaths(sourceRoot, catalog);
  for (const internal of EXCLUDED_INTERNAL_PATHS) {
    assert.equal(allowlist.includes(internal), false, `${internal} must not be in allowlist`);
  }
  for (const expectedPublic of ["styles.css", "robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt", "og-image.png", "data/catalog.json"]) {
    assert.ok(allowlist.includes(expectedPublic), `${expectedPublic} must be in allowlist`);
  }
  assert.equal(STATIC_PUBLIC_PATHS.includes("_headers"), false, "_headers must NOT be in STATIC_PUBLIC_PATHS");
  assert.equal(allowlist.includes("_headers"), false, "_headers must NOT be in public allowlist");
  for (const modPath of REQUIRED_PUBLIC_SRC_MODULES) {
    assert.ok(allowlist.includes(modPath), `${modPath} must be in public allowlist`);
  }

  const manifest = await buildPagesArtifact({ sourceRoot, outDir, sourceSha, snapshotId });
  assert.equal(manifest.version, 1);
  for (const modPath of REQUIRED_PUBLIC_SRC_MODULES) {
    assert.equal(Object.hasOwn(manifest.files, modPath), true, `${modPath} must be in deployment manifest`);
  }
  for (const internal of EXCLUDED_INTERNAL_PATHS) {
    assert.equal(Object.hasOwn(manifest.files, internal), false);
    await assert.rejects(readFile(join(outDir, ...internal.split("/"))));
  }

  const probeResult = await probeArtifactDirectory({ artifactDir: outDir, sourceSha, snapshotId });
  assert.equal(probeResult.snapshotId, snapshotId);
  assert.equal(probeResult.files, Object.keys(manifest.files).length);

  await rm(join(sourceRoot, "src", "app.bundle.js"));
  await assert.rejects(
    () => collectPublicArtifactPaths(sourceRoot, catalog),
    /missing required public src module: src\/app\.bundle\.js/,
  );
});

test("inspectProductionState validates v1 manifest and handles 404", () => {
  const v1Bytes = Buffer.from(JSON.stringify({ version: 1, sourceSha, snapshotId, files: { "index.html": "b".repeat(64) } }));
  assert.equal(inspectProductionState({ httpStatus: "200", manifestBytes: v1Bytes, fallbackSourceSha: "f".repeat(40) }).version, 1);
  assert.equal(inspectProductionState({ httpStatus: "404", manifestBytes: Buffer.from(""), fallbackSourceSha: sourceSha }).manifestStatus, "verified_404");
});
