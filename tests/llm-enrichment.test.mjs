import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_ENRICHMENT_MODEL, isEnrichmentModel, resolveEnrichmentModel } from "../scripts/enrichment-models.mjs";
import {
  SUMMARY_LOCALES,
  buildDeterministicReadmeFallback,
  enrichRepositorySummary,
  validLocaleSummaries,
} from "../scripts/llm-enrichment.mjs";

const sampleFact = {
  slug: "acme/turbo-agent",
  display_slug: "acme / turbo-agent",
  description: "Fast local agent runner with MCP support",
  primary_language: "TypeScript",
  topics: ["agent", "mcp", "cli"],
  readme_content_sha256: "a".repeat(64),
};

function makeSummaries(prefix = "Summary") {
  return Object.fromEntries(SUMMARY_LOCALES.map(locale => [
    locale,
    {
      goal: `${prefix} goal (${locale})`,
      usage: `npx acme-turbo-agent --run (${locale})`,
      pros: `Fast local execution (${locale})`,
      cons: `Requires Node 22+ (${locale})`,
      fit: `CLI developers (${locale})`,
    },
  ]));
}

test("resolveEnrichmentModel defaults to claude-haiku-4-5 and validates overrides", () => {
  assert.equal(DEFAULT_ENRICHMENT_MODEL, "claude-haiku-4-5");
  assert.equal(resolveEnrichmentModel({}), "claude-haiku-4-5");
  assert.equal(resolveEnrichmentModel({ ENRICHMENT_MODEL: "claude-sonnet-4-6" }), "claude-sonnet-4-6");
  assert.equal(isEnrichmentModel("claude-haiku-4-5"), true);
  assert.throws(() => resolveEnrichmentModel({ ENRICHMENT_MODEL: "gpt-invalid" }), /Unsupported ENRICHMENT_MODEL/);
});

test("incremental content-hash cache hit returns retained with 0 LLM calls", async () => {
  const cachedSummaries = makeSummaries("Cached");
  let fetchCalled = false;
  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent",
    cache: {
      "acme/turbo-agent": {
        readme_content_sha256: sampleFact.readme_content_sha256,
        model: "claude-haiku-4-5",
        generated_at: "2026-12-26T00:00:00.000Z",
        summaries: cachedSummaries,
      },
    },
    env: { ANTHROPIC_API_KEY: "test-key" },
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error("should not call fetch on cache hit");
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(result.status, "retained");
  assert.equal(result.fromCache, true);
  assert.deepEqual(result.summaries, cachedSummaries);
});

test("Anthropic Messages adapter sends expected headers, retries 429, and returns verified summaries", async () => {
  const apiSummaries = makeSummaries("Live");
  const calls = [];
  const sleeps = [];
  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```bash\nnpm install -g turbo-agent\n```",
    cache: {},
    env: { ANTHROPIC_API_KEY: "ant-test-key", ENRICHMENT_MODEL: "claude-haiku-4-5" },
    sleep: async ms => { sleeps.push(ms); },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      }
      return new Response(JSON.stringify({
        content: [{ type: "text", text: `\`\`\`json\n${JSON.stringify(apiSummaries)}\n\`\`\`` }],
      }), { status: 200 });
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[1].init.headers["x-api-key"], "ant-test-key");
  assert.equal(calls[1].init.headers["anthropic-version"], "2023-06-01");
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.model, "claude-haiku-4-5");
  assert.equal(sleeps.length, 1);
  assert.equal(result.status, "verified");
  assert.equal(result.fromCache, false);
  assert.deepEqual(result.summaries, apiSummaries);
  assert.equal(result.cacheEntry.readme_content_sha256, sampleFact.readme_content_sha256);
});

test("missing ANTHROPIC_API_KEY preserves prior cache or degrades deterministically without throwing", async () => {
  const prior = makeSummaries("Prior");
  const retained = await enrichRepositorySummary({
    fact: { ...sampleFact, readme_content_sha256: "b".repeat(64) },
    readmeMarkdown: "# Updated",
    cache: {
      "acme/turbo-agent": {
        readme_content_sha256: "a".repeat(64),
        model: "claude-haiku-4-5",
        generated_at: "2026-12-25T00:00:00.000Z",
        summaries: prior,
      },
    },
    env: {},
  });
  assert.equal(retained.status, "retained");
  assert.deepEqual(retained.summaries, prior);

  const degraded = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n## Features\nFast local inference.\n\n```sh\nnpx turbo-agent\n```",
    cache: {},
    env: {},
  });
  assert.equal(degraded.status, "degraded");
  assert.equal(validLocaleSummaries(degraded.summaries), true);
  assert.match(degraded.summaries.en.usage, /npx turbo-agent/);
});

test("quota exhaustion (429) or outage falls back to deterministic README extraction cleanly", async () => {
  const sleeps = [];
  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```bash\nuv tool install turbo-agent\n```",
    cache: {},
    env: { ANTHROPIC_API_KEY: "ant-test-key" },
    sleep: async ms => { sleeps.push(ms); },
    fetchImpl: async () => new Response("quota exceeded", { status: 429 }),
  });
  assert.equal(result.status, "degraded");
  assert.equal(validLocaleSummaries(result.summaries), true);
  assert.match(result.summaries.ko.usage, /uv tool install turbo-agent/);
  assert.equal(sleeps.length, 2);

  const direct = buildDeterministicReadmeFallback(sampleFact, "");
  assert.equal(validLocaleSummaries(direct), true);
});
