import assert from "node:assert/strict";
import test from "node:test";
import {
  MATRIX_CSV_COLUMNS,
  buildMatrixModel,
  buildModel,
  buildShareUrl,
  buildSourceUrl,
  copyText,
  csvCell,
  downloadText,
  fileName,
  formulaRisk,
  matrixFileName,
  matrixToCsv,
  matrixToJson,
  toCsv,
  toJson,
} from "../src/export.js";
import { periodGain } from "../src/ui-motion.js";

function repository(slug, overrides = {}) {
  return {
    slug,
    name: slug,
    desc: `Description for ${slug}`,
    lang: "JavaScript",
    topics: ["export", "testing"],
    stars: 100,
    forks: 10,
    issues: 2,
    contributors: 3,
    pushed_at: "2026-08-26",
    latest_release: null,
    ...overrides,
  };
}

function modelOptions(repositories) {
  const membershipStatus = new Map(repositories.map(repo => [repo.slug.toLowerCase(), "stayed"]));
  if (membershipStatus.has("owner/second")) membershipStatus.set("owner/second", "reentered");
  return {
    repositories,
    state: {
      favOnly: true,
      period: "weekly",
      lang: "JavaScript",
      fields: ["dev-tools"],
      forms: ["cli"],
      excludeAi: true,
      excludeDocs: false,
      newOnly: false,
      q: "export",
      sort: "stars",
    },
    sourceUrl: "https://example.test/trending/?period=weekly&sort=stars&view=favorites&lang=JavaScript&field=dev-tools&tag=cli&exclude=ai&q=export",
    exportedAt: "2026-08-26T12:34:56.789Z",
    membershipStatus,
    gainOf: repo => (repo.slug === "owner/second" ? 22 : 11),
  };
}

test("membership output uses only the canonical public statuses", () => {
  const repositories = [
    repository("owner/legacy-baseline"),
    repository("owner/current-baseline"),
    repository("owner/new"),
    repository("owner/reentered"),
    repository("owner/stayed"),
  ];
  const options = modelOptions(repositories);
  options.membershipStatus = new Map([
    ["owner/legacy-baseline", "baseline"],
    ["owner/current-baseline", "baseline_present"],
    ["owner/new", "new"],
    ["owner/reentered", "reentered"],
    ["owner/stayed", "stayed"],
  ]);

  const model = buildModel(options);
  assert.deepEqual(
    model.repositories.map(repo => repo.membershipStatus),
    ["baseline_present", "baseline_present", "new", "reentered", "stayed"],
  );
  const json = toJson(model);
  const csv = toCsv(model);
  assert.equal((json.match(/"membershipStatus": "baseline_present"/g) ?? []).length, 2);
  assert.doesNotMatch(json, /"membershipStatus": "baseline"/);
  assert.equal((csv.match(/,baseline_present\r\n/g) ?? []).length, 2);
  assert.doesNotMatch(csv, /,baseline\r\n/);
});

test("membership export fails closed for missing or unknown status", () => {
  for (const status of [undefined, "unknown"]) {
    const repositories = [repository("owner/repo")];
    const options = modelOptions(repositories);
    options.membershipStatus = status === undefined
      ? new Map()
      : new Map([["owner/repo", status]]);
    assert.throws(
      () => buildModel(options),
      /membership status is invalid/,
    );
  }
});

test("new-only and excludeDocs export states allow only whitelisted URL values", () => {
  const repositories = [repository("owner/repo")];
  const options = modelOptions(repositories);
  options.state = { ...options.state, newOnly: true, excludeDocs: true };
  options.sourceUrl = "https://example.test/trending/?membership=new&exclude=ai,docs";

  const model = buildModel(options);
  assert.equal(model.filters.newOnly, true);
  assert.equal(model.filters.excludeDocs, true);
  assert.equal(model.sourceUrl, "https://example.test/trending/?membership=new&exclude=ai,docs");

  const location = { origin: "https://example.test", pathname: "/trending/" };
  assert.equal(
    buildSourceUrl(location, options.state, () => "?membership=new&exclude=docs"),
    "https://example.test/trending/?membership=new&exclude=docs",
  );
  assert.equal(
    buildShareUrl(location, options.state, () => "?exclude=ai,docs"),
    "https://example.test/trending/?exclude=ai,docs",
  );
  for (const query of [
    "?membership=stayed",
    "?membership=",
    "?membership=NEW",
    "?membership=new&membership=new",
    "?exclude=other",
    "?exclude=ai&exclude=docs",
  ]) {
    assert.throws(
      () => buildSourceUrl(location, options.state, () => query),
      /whitelisted/,
    );
  }
});

test("model preserves the exact visible order and exposes only the public contract", () => {
  const visible = [repository("owner/second"), repository("owner/first")];
  const model = buildModel(modelOptions(visible));
  const serialized = toJson(model);
  const plainModel = JSON.parse(serialized);

  assert.equal(plainModel.schemaVersion, 1);
  assert.equal(plainModel.exportedAt, "2026-08-26T12:34:56.789Z");
  assert.equal(plainModel.resultCount, 2);
  assert.deepEqual(plainModel.filters, {
    view: "favorites",
    period: "weekly",
    lang: "JavaScript",
    field: ["dev-tools"],
    tag: ["cli"],
    excludeAi: true,
    excludeDocs: false,
    newOnly: false,
    q: "export",
    sort: "stars",
  });
  assert.deepEqual(plainModel.repositories.map(repo => repo.slug), ["owner/second", "owner/first"]);
  assert.deepEqual(plainModel.repositories.map(repo => repo.periodGain), [22, 11]);
  assert.deepEqual(plainModel.repositories.map(repo => repo.membershipStatus), ["reentered", "stayed"]);
  assert.deepEqual(Object.keys(plainModel.repositories[0]), [
    "slug", "name", "description", "language", "topics", "stars", "forks", "issues",
    "contributors", "periodGain", "pushedAt", "latestRelease", "membershipStatus",
  ]);
  for (const privateName of ["uid", "favorites", "hidden", "localStorage"]) {
    assert.equal(Object.hasOwn(plainModel, privateName), false);
    assert.equal(Object.hasOwn(plainModel.filters, privateName), false);
  }
  for (const privateValue of ["owner/private", "gh-favs", "gh-hidden"]) {
    assert.doesNotMatch(serialized, new RegExp(privateValue, "i"));
  }
});

test("All export preserves the rendered order without period gain", () => {
  const visible = [
    repository("owner/second", { stars_daily: 22, stars_weekly: 44 }),
    repository("owner/first", { stars_daily: 11, stars_weekly: 33 }),
  ];
  const options = modelOptions(visible);
  options.state = { ...options.state, period: "all", sort: "trending" };
  options.sourceUrl = "https://example.test/trending/";
  options.gainOf = repo => periodGain(repo, options.state.period);

  const model = buildModel(options);
  assert.deepEqual(model.repositories.map(repo => repo.slug), ["owner/second", "owner/first"]);
  assert.deepEqual(model.repositories.map(repo => repo.periodGain), [null, null]);
});

test("empty and 75-item exports keep count and order without coercing public values", () => {
  const empty = buildModel(modelOptions([]));
  assert.equal(empty.resultCount, 0);
  assert.deepEqual(empty.repositories, []);

  const repositories = Array.from({ length: 75 }, (_, index) => repository(`owner/repo-${index}`, {
    desc: `${"긴 한글 필드 ".repeat(40)}${index}`,
    stars: index === 0 ? "100" : index,
  }));
  const large = buildModel(modelOptions(repositories));
  assert.equal(large.resultCount, 75);
  assert.equal(large.repositories[0].stars, null);
  assert.equal(large.repositories[74].slug, "owner/repo-74");
  assert.throws(
    () => buildModel(modelOptions([...repositories, repository("owner/repo-75")])),
    /0-75/,
  );
});

test("CSV uses documented columns, UTF-8 BOM, RFC-style quoting, and formula defense including | and ;", () => {
  const dangerous = repository("owner/danger", {
    name: "  +SUM(A1:A2)",
    desc: "=1+1, \"quoted\"\r\n다음 줄",
    lang: "\t@command",
    topics: ["comma,value", "quote\"value", "줄\n바꿈"],
    stars: 123,
  });
  const model = buildModel(modelOptions([dangerous]));
  const csv = toCsv(model);

  assert.ok(csv.startsWith("\uFEFFslug,name,description,language,topics,stars,forks,issues,contributors,period_gain,pushed_at,latest_release,membership_status\r\n"));
  assert.match(csv, /"'  \+SUM\(A1:A2\)"/);
  assert.match(csv, /"'=1\+1, ""quoted""\r\n다음 줄"/);
  assert.match(csv, /"'\t@command"/);
  assert.match(csv, /"comma,value \| quote""value \| 줄\n바꿈"/);
  assert.match(csv, /,123,10,2,3,11,/);
  assert.ok(csv.endsWith("\r\n"));

  for (const value of ["-2+3", " @SUM(A1)", "\rcommand", "\ncommand", "+1", "@cmd", "|calc", " ;cmd", ";=1+1"]) {
    assert.equal(formulaRisk(value), true);
    assert.ok(csvCell(value).startsWith("'") || csvCell(value).startsWith("\"'"));
  }
  assert.equal(formulaRisk("safe | middle ; ok"), false);
  assert.equal(csvCell(42), "42");
});

test("JSON serialization reports a bounded failure and never leaks the raw exception", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => toJson(cyclic), error => {
    assert.equal(error.message, "JSON export serialization failed");
    assert.doesNotMatch(error.message, /circular|cyclic/i);
    return true;
  });
});

test("source URL is rebuilt only from the whitelisted state", () => {
  const location = {
    origin: "https://example.test",
    pathname: "/trending/",
    search: "?uid=secret&hidden=owner/private",
    hash: "#favorites=secret",
  };
  const state = modelOptions([]).state;
  const url = buildSourceUrl(location, state, value => {
    assert.equal(value, state);
    return "?period=weekly&sort=stars&view=favorites&field=dev-tools&tag=cli&exclude=ai&q=export";
  });

  assert.equal(url, "https://example.test/trending/?period=weekly&sort=stars&view=favorites&field=dev-tools&tag=cli&exclude=ai&q=export");
  assert.doesNotMatch(url, /uid|hidden|localStorage|#|owner%2Fprivate/i);
  assert.throws(
    () => buildSourceUrl(location, state, () => "?uid=secret"),
    /whitelisted/,
  );
});

test("download helper removes anchors immediately and revokes Blob URLs after the click task", () => {
  const clicked = [];
  const removed = [];
  const appended = [];
  const revoked = [];
  const scheduled = [];
  const blobs = [];
  let sequence = 0;
  const documentRef = {
    body: { appendChild: anchor => appended.push(anchor) },
    createElement: tag => ({
      tag,
      click() { clicked.push(this.download); },
      remove() { removed.push(this.download); },
    }),
  };
  class BlobCtor {
    constructor(parts, options) {
      this.parts = parts;
      this.options = options;
      blobs.push(this);
    }
  }
  const urlApi = {
    createObjectURL: () => `blob:test-${++sequence}`,
    revokeObjectURL: value => revoked.push(value),
  };

  for (const filename of ["one.csv", "two.json"]) {
    downloadText({
      text: "payload",
      filename,
      mimeType: "text/plain",
      documentRef,
      urlApi,
      BlobCtor,
      schedule: callback => scheduled.push(callback),
    });
  }
  assert.deepEqual(clicked, ["one.csv", "two.json"]);
  assert.deepEqual(removed, ["one.csv", "two.json"]);
  assert.equal(appended.length, 2);
  assert.deepEqual(revoked, []);
  assert.equal(scheduled.length, 2);
  scheduled.splice(0).forEach(callback => callback());
  assert.deepEqual(revoked, ["blob:test-1", "blob:test-2"]);
  assert.equal(blobs.length, 2);

  documentRef.createElement = () => ({
    click() { throw new Error("injected click denial"); },
    remove() { removed.push("failed"); },
  });
  assert.throws(() => downloadText({
    text: "payload",
    filename: "failed.csv",
    mimeType: "text/plain",
    documentRef,
    urlApi,
    BlobCtor,
    schedule: callback => scheduled.push(callback),
  }), /download failed/);
  assert.equal(removed.at(-1), "failed");
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.equal(revoked.at(-1), "blob:test-3");
});

test("fileName formats daily csv and json filenames", () => {
  assert.equal(fileName("csv", "2026-08-26T12:34:56.789Z"), "github-trending-current-2026-08-26.csv");
  assert.equal(fileName("json", "2026-08-26T12:34:56.789Z"), "github-trending-current-2026-08-26.json");
  assert.throws(() => fileName("txt", "2026-08-26T12:34:56.789Z"), /invalid export file type/);
});

test("clipboard success and denial use an explicit bounded contract", async () => {
  const writes = [];
  await copyText("https://example.test/view", { writeText: async value => writes.push(value) });
  assert.deepEqual(writes, ["https://example.test/view"]);
  await assert.rejects(
    copyText("https://example.test/view", { writeText: async () => { throw new Error("raw permission detail"); } }),
    error => {
      assert.equal(error.message, "Clipboard copy failed");
      assert.doesNotMatch(error.message, /raw permission detail/);
      return true;
    },
  );
  await assert.rejects(copyText("x", null), /Clipboard copy failed/);
});

test("buildMatrixModel, matrixToCsv, matrixToJson, and matrixFileName support Blueprint comparison matrix exports", () => {
  const repos = [
    repository("owner/alpha", {
      stars: 2000,
      stars_daily: 120,
      pushed_at: "2026-08-25",
      release_tag: "v1.4.0",
      latest_release: "2026-08-20",
      license_spdx: "MIT",
      health_score: 94,
      install_command: "npx alpha-cli",
    }),
    repository("owner/beta", {
      stars: 500,
      stars_daily: 30,
      pushed_at: "2026-08-10",
      latest_release_at: "2026-08-01",
      license_spdx: "NOASSERTION",
      has_license: true,
      health_score: 60,
      summary_status: "held",
    }),
  ];
  const summaries = new Map([
    ["owner/alpha", { goal: "Alpha goal", usage: "Run `npx alpha-cli`", pros: "Fast", cons: "=RISK()", fit: "CLI users" }],
    ["owner/beta", { goal: "Should be hidden when held", usage: "npm i beta", pros: "P", cons: "C", fit: "F" }],
  ]);

  const model = buildMatrixModel({
    repositories: repos,
    summaries,
    period: "daily",
    sourceUrl: "https://example.test/trending/?period=daily",
    exportedAt: "2026-08-26T12:34:56.789Z",
  });

  assert.equal(model.schemaVersion, 1);
  assert.equal(model.kind, "comparison-matrix");
  assert.equal(model.period, "daily");
  assert.equal(model.resultCount, 2);
  assert.deepEqual(model.repositories[0], {
    slug: "owner/alpha",
    install_command: "npx alpha-cli",
    goal: "Alpha goal",
    pros: "Fast",
    cons: "=RISK()",
    fit: "CLI users",
    pushed_at: "2026-08-25",
    latest_release: "v1.4.0",
    license_spdx: "MIT",
    health_score: 94,
    stars: 2000,
    period_gain: 120,
  });
  assert.deepEqual(model.repositories[1], {
    slug: "owner/beta",
    install_command: null,
    goal: "Description for owner/beta",
    pros: "",
    cons: "",
    fit: "",
    pushed_at: "2026-08-10",
    latest_release: "2026-08-01",
    license_spdx: null,
    health_score: 60,
    stars: 500,
    period_gain: 30,
  });

  const csv = matrixToCsv(model);
  assert.ok(csv.startsWith(`\uFEFF${MATRIX_CSV_COLUMNS.join(",")}\r\n`));
  assert.match(csv, /"'=RISK\(\)"/);
  assert.match(csv, /,v1\.4\.0,MIT,94,2000,120\r\n/);

  const parsedJson = JSON.parse(matrixToJson(model));
  assert.equal(parsedJson.kind, "comparison-matrix");
  assert.equal(parsedJson.repositories.length, 2);

  assert.equal(matrixFileName("csv", "2026-08-26T12:34:56.789Z"), "github-trending-matrix-2026-08-26.csv");
  assert.equal(matrixFileName("json", "2026-08-26T12:34:56.789Z"), "github-trending-matrix-2026-08-26.json");
  assert.throws(() => matrixFileName("xml", "2026-08-26T12:34:56.789Z"), /invalid export file type/);
  assert.throws(() => matrixToCsv({ schemaVersion: 1, repositories: [] }), /invalid matrix CSV export model/);
  assert.throws(() => matrixToJson({ schemaVersion: 1, repositories: [] }), /invalid matrix JSON export model/);
  assert.throws(
    () => buildMatrixModel({ repositories: [repos[0], repos[0]], sourceUrl: "https://example.test/", exportedAt: "2026-08-26T12:34:56.789Z" }),
    /identity is invalid/,
  );
});
