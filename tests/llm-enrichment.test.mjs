import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_ENRICHMENT_MODEL, OPENAI_MODEL_RE, isEnrichmentModel, resolveEnrichmentModel } from "../scripts/enrichment-models.mjs";
import {
  SUMMARY_LOCALES,
  buildDeterministicReadmeFallback,
  buildOpenAiPrompt,
  detectSummaryDefects,
  enrichRepositorySummary,
  extractInstallCommand,
  extractInstallCommandFromUsage,
  extractInstallCommands,
  isPlaceholderOrGenericText,
  validLocaleSummaries,
} from "../scripts/llm-enrichment.mjs";
import { SUMMARY_QUALITY_QUESTION_IDS } from "../scripts/summary-quality.mjs";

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

test("resolveEnrichmentModel defaults to gpt-4.1-mini and validates OpenAI model overrides", () => {
  assert.equal(DEFAULT_ENRICHMENT_MODEL, "gpt-4.1-mini");
  assert.equal(OPENAI_MODEL_RE instanceof RegExp, true);
  assert.equal(resolveEnrichmentModel({}), "gpt-4.1-mini");
  assert.equal(resolveEnrichmentModel({ ENRICHMENT_MODEL: "gpt-4.1" }), "gpt-4.1");
  assert.equal(resolveEnrichmentModel({ ENRICHMENT_MODEL: "gpt-5-mini" }), "gpt-5-mini");
  assert.equal(resolveEnrichmentModel({ ENRICHMENT_MODEL: "o3-mini" }), "o3-mini");
  assert.equal(isEnrichmentModel("gpt-4.1-mini"), true);
  assert.equal(isEnrichmentModel("o3-mini"), true);
  assert.equal(isEnrichmentModel("claude-3-5-haiku"), false);
  assert.throws(() => resolveEnrichmentModel({ ENRICHMENT_MODEL: "claude-3-5-haiku" }), /Unsupported ENRICHMENT_MODEL/);
  assert.throws(() => resolveEnrichmentModel({ ENRICHMENT_MODEL: "invalid-model" }), /Unsupported ENRICHMENT_MODEL/);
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
        model: "gpt-4.1-mini",
        generated_at: "2026-12-26T00:00:00.000Z",
        summaries: cachedSummaries,
      },
    },
    env: { OPENAI_API_KEY: "test-key" },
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

test("OpenAI Chat Completions adapter sends Bearer headers, retries 429, and omits temperature on reasoning models", async () => {
  const apiSummaries = makeSummaries("Live");
  const calls = [];
  const sleeps = [];
  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```bash\nnpm install -g turbo-agent\n```",
    cache: {},
    env: { OPENAI_API_KEY: "openai-test-key", ENRICHMENT_MODEL: "gpt-4.1-mini" },
    sleep: async ms => { sleeps.push(ms); },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(apiSummaries) }, finish_reason: "stop" }],
      }), { status: 200 });
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[1].init.headers.Authorization, "Bearer openai-test-key");
  assert.equal(calls[1].init.headers["Content-Type"], "application/json");
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.model, "gpt-4.1-mini");
  assert.equal(body.max_completion_tokens, 8192);
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.temperature, 0.2);
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[1].role, "user");
  assert.equal(sleeps.length, 1);
  assert.equal(result.status, "verified");
  assert.equal(result.fromCache, false);
  assert.deepEqual(result.summaries, apiSummaries);
  assert.equal(result.cacheEntry.readme_content_sha256, sampleFact.readme_content_sha256);

  for (const reasoningModel of ["o3-mini", "gpt-5-mini"]) {
    const reasoningCalls = [];
    const reasoningResult = await enrichRepositorySummary({
      fact: sampleFact,
      readmeMarkdown: "# Turbo Agent",
      cache: {},
      env: { OPENAI_API_KEY: "openai-test-key", ENRICHMENT_MODEL: reasoningModel },
      fetchImpl: async (url, init) => {
        reasoningCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(apiSummaries) }, finish_reason: "stop" }],
        }), { status: 200 });
      },
    });
    assert.equal(reasoningResult.status, "verified");
    assert.equal("temperature" in reasoningCalls[0], false, `${reasoningModel} must omit temperature`);
  }
});

test("missing OPENAI_API_KEY preserves prior cache or degrades deterministically without throwing", async () => {
  const prior = makeSummaries("Prior");
  const retained = await enrichRepositorySummary({
    fact: { ...sampleFact, readme_content_sha256: "b".repeat(64) },
    readmeMarkdown: "# Updated",
    cache: {
      "acme/turbo-agent": {
        readme_content_sha256: "a".repeat(64),
        model: "gpt-4.1-mini",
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

test("transient 429 or outage retries and falls back to deterministic README extraction cleanly", async () => {
  const sleeps = [];
  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```bash\nuv tool install turbo-agent\n```",
    cache: {},
    env: { OPENAI_API_KEY: "openai-test-key" },
    sleep: async ms => { sleeps.push(ms); },
    fetchImpl: async () => new Response("rate limit reached, retry soon", { status: 429 }),
  });
  assert.equal(result.status, "degraded");
  assert.equal(validLocaleSummaries(result.summaries), true);
  assert.match(result.summaries.ko.usage, /uv tool install turbo-agent/);
  assert.equal(sleeps.length, 2);

  const direct = buildDeterministicReadmeFallback(sampleFact, "");
  assert.equal(validLocaleSummaries(direct), true);
});

test("systemic OpenAI errors (401/402/403 and 429 insufficient_quota/billing_hard_limit_reached) fast-fail without sleeps and trip shared circuitBreaker", async () => {
  const systemicCases = [
    { status: 401, body: "invalid_api_key" },
    { status: 402, body: "payment required" },
    { status: 403, body: "forbidden" },
    { status: 429, body: JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }) },
    { status: 429, body: JSON.stringify({ error: { code: "billing_hard_limit_reached" } }) },
  ];

  for (const testCase of systemicCases) {
    const sleeps = [];
    let apiCalls = 0;
    const circuitBreaker = { tripped: false, reason: null };
    const prior = makeSummaries("PriorValid");

    const first = await enrichRepositorySummary({
      fact: sampleFact,
      readmeMarkdown: "# Turbo Agent",
      cache: {},
      env: { OPENAI_API_KEY: "openai-test-key" },
      sleep: async ms => { sleeps.push(ms); },
      circuitBreaker,
      fetchImpl: async () => {
        apiCalls += 1;
        return new Response(testCase.body, { status: testCase.status });
      },
    });

    assert.equal(apiCalls, 1, `HTTP ${testCase.status} should not retry`);
    assert.equal(sleeps.length, 0, `HTTP ${testCase.status} should not sleep`);
    assert.equal(first.status, "degraded");
    assert.equal(first.systemicError, true);
    assert.equal(circuitBreaker.tripped, true);

    const second = await enrichRepositorySummary({
      fact: { ...sampleFact, slug: "acme/second-repo", readme_content_sha256: "b".repeat(64) },
      readmeMarkdown: "# Second",
      cache: {
        "acme/second-repo": {
          readme_content_sha256: "a".repeat(64),
          model: "gpt-4.1-mini",
          generated_at: "2026-12-25T00:00:00.000Z",
          summaries: prior,
        },
      },
      env: { OPENAI_API_KEY: "openai-test-key" },
      sleep: async ms => { sleeps.push(ms); },
      circuitBreaker,
      fetchImpl: async () => {
        apiCalls += 1;
        throw new Error("should not call fetch when circuitBreaker is tripped");
      },
    });
    assert.equal(apiCalls, 1);
    assert.equal(second.status, "retained");
    assert.equal(second.systemicError, true);
    assert.deepEqual(second.summaries, prior);
  }
});

function typeSafeResponse(overrides = {}) {
  const answers = Object.fromEntries(SUMMARY_QUALITY_QUESTION_IDS.map(id => [
    id,
    { type: "noul", noul: overrides[id] ?? (id.startsWith("defers_") ? 0.01 : 0.92) },
  ]));
  return new Response(JSON.stringify({ answers, model: "jev-1.13.0" }), { status: 200 });
}

test("buildOpenAiPrompt enforces source-binding, 5-locale cautious hedging, deferral ban, and correction feedback", () => {
  const prompt = buildOpenAiPrompt(sampleFact, "# Turbo Agent\n\n```sh\nnpm install -g turbo-agent\n```", {
    correctionFeedback: ["[en.cons] GENERIC_OR_PLACEHOLDER: Summary bundle contains a generic or placeholder en.cons"],
  });
  assert.match(prompt, /Strict source-binding/i);
  assert.match(prompt, /cautious hedging on inferred cons & fit/i);
  assert.match(prompt, /may \/ might \/ appears \/ likely/);
  assert.match(prompt, /수 있습니다 \/ 가능성 \/ 보입니다/);
  assert.match(prompt, /可能 \/ 或许 \/ 似乎/);
  assert.match(prompt, /puede \/ podría \/ parece/);
  assert.match(prompt, /可能性があります \/ かもしれません \/ 思われます/);
  assert.match(prompt, /Ban deferrals/i);
  assert.match(prompt, /Previous attempt defects/);
  assert.match(prompt, /\[en\.cons\] GENERIC_OR_PLACEHOLDER/);
});

test("5-locale deferral detection rejects deferrals and avoids false positives on Spanish and Chinese prose", () => {
  for (const bad of [
    "TODO: fill this later",
    "TBD by maintainers",
    "placeholder summary",
    "Check the upstream README for setup details.",
    "Check out the README for more info.",
    "Consult the official docs for flags.",
    "Refer to the documentation before running.",
    "자세한 옵션은 README를 확인하세요.",
    "공식 문서를 참조하세요.",
    "확인 필요",
    "请查看文档了解详细用法。",
    "建议参考官方README配置。",
    "请参考项目文档获取配置。",
    "Consulta el README para más detalles.",
    "Revisa la documentación oficial.",
    "Puedes revisar la documentación oficial.",
    "詳細はREADMEを確認してください。",
    "ドキュメントを参照してください。",
    "公式ドキュメントをご覧ください。",
  ]) {
    assert.equal(isPlaceholderOrGenericText(bad), true, `expected rejection for: ${bad}`);
  }

  for (const valid of [
    "Se distribuye todo bajo licencia MIT.",
    "Usa el método de autenticación OAuth para resolver conflictos.",
    "Designed to oversee distributed job queues and oversee docs generation.",
    "包含参考文档与完整示例，可直接使用。",
    "附带 Swagger UI(/docs)和 ReDoc(/redoc)参考文档",
    "Aplica un flujo completo para volver a ejecutar tareas.",
  ]) {
    assert.equal(isPlaceholderOrGenericText(valid), false, `unexpected false positive for: ${valid}`);
  }

  const defective = makeSummaries("Bad");
  defective.es.cons = "Consulta el README para ver límites.";
  defective.ko.fit = "";
  delete defective.ja;
  const defects = detectSummaryDefects(defective);
  assert.ok(defects.some(d => d.locale === "es" && d.field === "cons" && d.code === "GENERIC_OR_PLACEHOLDER"));
  assert.ok(defects.some(d => d.locale === "ko" && d.field === "fit" && d.code === "INVALID_SCHEMA"));
  assert.equal(defects.filter(d => d.locale === "ja" && d.code === "INVALID_SCHEMA").length, 5);
  assert.equal(validLocaleSummaries(defective), false);
});

test("TypeSafe findings.defects triggers correction retry and caches verified only after passing", async () => {
  const firstAttempt = makeSummaries("Attempt1");
  const secondAttempt = makeSummaries("Attempt2");
  const openAiPrompts = [];
  let typeSafeCalls = 0;

  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```sh\nnpx acme-turbo-agent\n```",
    cache: {},
    env: { OPENAI_API_KEY: "openai-key", TYPESAFE_API_KEY: "ts-key" },
    fetchImpl: async (url, init) => {
      if (url === "https://api.openai.com/v1/chat/completions") {
        const body = JSON.parse(init.body);
        const userMessage = body.messages.find(m => m.role === "user")?.content ?? "";
        openAiPrompts.push(userMessage);
        const chosen = openAiPrompts.length === 1 ? firstAttempt : secondAttempt;
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(chosen) }, finish_reason: "stop" }],
        }), { status: 200 });
      }
      if (url === "https://api.typesafe.ai/v1/systemone") {
        typeSafeCalls += 1;
        if (typeSafeCalls === 1) {
          return typeSafeResponse({ defers_cons: 0.91 });
        }
        return typeSafeResponse({ defers_cons: 0.02, qualified_cons: 0.3, qualified_fit: 0.95, usage_role: 0.95 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(openAiPrompts.length, 2);
  assert.equal(typeSafeCalls, 2);
  assert.match(openAiPrompts[1], /Previous attempt defects/);
  assert.match(openAiPrompts[1], /en\.cons/);
  assert.match(openAiPrompts[1], /defers_cons=0\.91/);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.summaries, secondAttempt);
  assert.ok(result.cacheEntry);
  assert.deepEqual(result.cacheEntry.summaries, secondAttempt);
  assert.deepEqual(result.qualityWarnings, [{ code: "INFERENCE_HEDGE", locale: "en", field: "cons" }]);
});

test("skips external TypeSafe API call when summaries.en already fails deterministic detectSummaryDefects", async () => {
  const attempt1BadSchema = makeSummaries("Attempt1");
  attempt1BadSchema.en.cons = "";
  const attempt2BadDeferral = makeSummaries("Attempt2");
  attempt2BadDeferral.en.fit = "Check out the README for more info.";
  const attempt3Clean = makeSummaries("Attempt3");
  let openAiCalls = 0;
  let typeSafeCalls = 0;

  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```sh\nnpx acme-turbo-agent\n```",
    cache: {},
    env: { OPENAI_API_KEY: "openai-key", TYPESAFE_API_KEY: "ts-key" },
    fetchImpl: async url => {
      if (url === "https://api.openai.com/v1/chat/completions") {
        openAiCalls += 1;
        const chosen = openAiCalls === 1
          ? attempt1BadSchema
          : (openAiCalls === 2 ? attempt2BadDeferral : attempt3Clean);
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(chosen) }, finish_reason: "stop" }],
        }), { status: 200 });
      }
      if (url === "https://api.typesafe.ai/v1/systemone") {
        typeSafeCalls += 1;
        return typeSafeResponse({ defers_cons: 0.01, qualified_cons: 0.9, qualified_fit: 0.9, usage_role: 0.9 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(openAiCalls, 3);
  assert.equal(typeSafeCalls, 1);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.summaries, attempt3Clean);
});

test("persistent TypeSafe or deterministic defects across all retries are NEVER cached as verified", async () => {
  let openAiCalls = 0;
  const bad = makeSummaries("Deferring");
  const degraded = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent\n\n```sh\nnpm i -g acme-turbo-agent\n```",
    cache: {},
    env: { OPENAI_API_KEY: "openai-key", TYPESAFE_API_KEY: "ts-key" },
    maxCorrectionRetries: 2,
    fetchImpl: async url => {
      if (url === "https://api.openai.com/v1/chat/completions") {
        openAiCalls += 1;
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(bad) }, finish_reason: "stop" }],
        }), { status: 200 });
      }
      if (url === "https://api.typesafe.ai/v1/systemone") {
        return typeSafeResponse({ defers_cons: 0.88 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(openAiCalls, 3);
  assert.equal(degraded.status, "degraded");
  assert.equal(degraded.cacheEntry, null);
  assert.equal(validLocaleSummaries(degraded.summaries), true);
  assert.ok(Array.isArray(degraded.defects) && degraded.defects.length === 1);
  assert.equal(degraded.defects[0].field, "cons");

  const validPrior = makeSummaries("ValidPrior");
  const retained = await enrichRepositorySummary({
    fact: { ...sampleFact, readme_content_sha256: "b".repeat(64) },
    readmeMarkdown: "# Updated",
    cache: {
      "acme/turbo-agent": {
        readme_content_sha256: "a".repeat(64),
        model: "gpt-4.1-mini",
        generated_at: "2026-12-25T00:00:00.000Z",
        summaries: validPrior,
      },
    },
    env: { OPENAI_API_KEY: "openai-key", TYPESAFE_API_KEY: "ts-key" },
    maxCorrectionRetries: 1,
    fetchImpl: async url => {
      if (url === "https://api.openai.com/v1/chat/completions") {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(bad) }, finish_reason: "stop" }],
        }), { status: 200 });
      }
      return typeSafeResponse({ defers_fit: 0.8 });
    },
  });
  assert.equal(retained.status, "retained");
  assert.deepEqual(retained.summaries, validPrior);
  assert.deepEqual(retained.cacheEntry.summaries, validPrior);

  const pollutedPrior = makeSummaries("Polluted");
  pollutedPrior.ko.cons = "세부 사항은 README를 확인하세요.";
  const replacedPolluted = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent",
    cache: {
      "acme/turbo-agent": {
        readme_content_sha256: sampleFact.readme_content_sha256,
        model: "gpt-4.1-mini",
        generated_at: "2026-12-25T00:00:00.000Z",
        summaries: pollutedPrior,
      },
    },
    env: {},
  });
  assert.equal(replacedPolluted.status, "degraded");
  assert.equal(replacedPolluted.cacheEntry, null);
  assert.equal(validLocaleSummaries(replacedPolluted.summaries), true);
});

test("non-JSON OpenAI response exits immediately while truncated finish_reason=length JSON retries cleanly", async () => {
  let calls = 0;
  const result = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent",
    cache: {},
    env: { OPENAI_API_KEY: "openai-key" },
    maxCorrectionRetries: 3,
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { content: "not json at all" }, finish_reason: "stop" }],
      }), { status: 200 });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, "degraded");
  assert.equal(result.cacheEntry, null);

  const clean = makeSummaries("Recovered");
  const prompts = [];
  const recovered = await enrichRepositorySummary({
    fact: sampleFact,
    readmeMarkdown: "# Turbo Agent",
    cache: {},
    env: { OPENAI_API_KEY: "openai-key" },
    maxCorrectionRetries: 2,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      prompts.push(body.messages.find(m => m.role === "user")?.content ?? "");
      if (prompts.length === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: '{"en":{"goal":"truncated...' }, finish_reason: "length" }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(clean) }, finish_reason: "stop" }],
      }), { status: 200 });
    },
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /INVALID_JSON_FORMAT/);
  assert.equal(recovered.status, "verified");
  assert.deepEqual(recovered.summaries, clean);
});

test("extractInstallCommand, extractInstallCommands, and extractInstallCommandFromUsage validate shell commands strictly", () => {
  const md = [
    "# Sample",
    "```python",
    "python_code_should_be_ignored()",
    "```",
    "```bash",
    "# comment line",
    "curl -fsSL https://example.com/install.sh | \\",
    "  sh",
    "$ npx my-cli@latest init   # initialize workspace",
    "> go install github.com/acme/tool@latest",
    `npm install ${"very-long-package-".repeat(12)}`,
    "```",
    "```",
    "/plugin marketplace add acme/skills",
    "```",
  ].join("\n");

  assert.equal(extractInstallCommand(md), "npx my-cli@latest init");
  assert.deepEqual(extractInstallCommands(md, 3), [
    "npx my-cli@latest init",
    "go install github.com/acme/tool@latest",
    "/plugin marketplace add acme/skills",
  ]);
  assert.equal(extractInstallCommand("# No commands here\nJust prose."), null);
  assert.equal(
    extractInstallCommandFromUsage("View UI at `http://localhost:5000` or call `mlflow.openai.autolog()` then run `uvx mlflow server`."),
    "uvx mlflow server",
  );
  assert.equal(extractInstallCommandFromUsage("Open `http://localhost:5000` only."), null);
});

test("buildDeterministicReadmeFallback localizes all 5 locales with cautious hedging and zero English leaks", () => {
  const minimalFact = {
    slug: "acme/minimal-tool",
    display_slug: "acme / minimal-tool",
    description: "",
    primary_language: "",
    topics: [],
  };
  const fallback = buildDeterministicReadmeFallback(minimalFact, "");
  assert.equal(validLocaleSummaries(fallback), true);
  assert.deepEqual(detectSummaryDefects(fallback), []);

  for (const locale of ["ko", "zh-CN", "es", "ja"]) {
    assert.doesNotMatch(fallback[locale].pros, /open-source tooling/);
    assert.doesNotMatch(fallback[locale].fit, /general development/);
    assert.match(fallback[locale].usage, /git clone https:\/\/github\.com\/acme\/minimal-tool\.git/);
  }
  assert.match(fallback.en.cons, /\bmay\b/i);
  assert.match(fallback.en.fit, /\bMay\b/);
  assert.match(fallback.ko.cons, /가능성/);
  assert.match(fallback.ko.fit, /수 있습니다/);
  assert.match(fallback["zh-CN"].cons, /可能/);
  assert.match(fallback["zh-CN"].fit, /可能/);
  assert.match(fallback.es.cons, /pueden/);
  assert.match(fallback.es.fit, /Puede/);
  assert.match(fallback.ja.cons, /可能性があります/);
  assert.match(fallback.ja.fit, /可能性があります/);
});
