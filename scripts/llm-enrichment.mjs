import { resolveEnrichmentModel } from "./enrichment-models.mjs";
import { judgeSummaryQuality, summaryQualityConfigured, summaryQualityFindings } from "./summary-quality.mjs";

export const SUMMARY_LOCALES = Object.freeze(["en", "ko", "zh-CN", "es", "ja"]);
export const SUMMARY_FIELDS = Object.freeze(["goal", "usage", "pros", "cons", "fit"]);
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const RETRY_DELAYS_MS = Object.freeze([1500, 5000]);
const MAX_RETRY_AFTER_MS = 30_000;
const README_PROMPT_CHAR_LIMIT = 14_000;

const PLACEHOLDER_TOKEN_RE = /\bTODO\b|\bTBD\b/;
const GENERIC_PHRASE_RE = /placeholder|확인\s*필요|자동\s*요약|구체적인\s*설치\s*및\s*사용\s*절차는\s*저장소\s*README\s*원문을\s*확인한다|README(?:를|에서|\s*원문을)?\s*(?:확인|참고)/i;

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function isPlaceholderOrGenericText(text) {
  return PLACEHOLDER_TOKEN_RE.test(text) || GENERIC_PHRASE_RE.test(text);
}

export function validSummaryFields(value) {
  return Boolean(value)
    && !Array.isArray(value)
    && typeof value === "object"
    && Object.keys(value).length === SUMMARY_FIELDS.length
    && SUMMARY_FIELDS.every(field => typeof value[field] === "string" && value[field].trim().length > 0)
    && !SUMMARY_FIELDS.some(field => isPlaceholderOrGenericText(value[field]));
}

export function validLocaleSummaries(value) {
  return Boolean(value)
    && !Array.isArray(value)
    && typeof value === "object"
    && SUMMARY_LOCALES.every(locale => validSummaryFields(value[locale]));
}

function stripMarkdownNoise(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[`*_>#~|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractInstallCommands(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return [];
  const commands = [];
  const codeBlocks = [...markdown.matchAll(/```(?:sh|bash|zsh|shell|console|pwsh|powershell)?\r?\n([\s\S]*?)```/gi)];
  for (const [, block] of codeBlocks) {
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.replace(/^\$\s*/, "").trim();
      if (/^(?:npm|npx|pnpm|yarn|bun|pip|pip3|uv|cargo|go\s+install|brew|docker|git\s+clone|curl|irm)\b/i.test(line)) {
        commands.push(line.slice(0, 120));
        if (commands.length >= 2) return commands;
      }
    }
  }
  return commands;
}

function extractHeadings(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return [];
  return [...markdown.matchAll(/^#{1,3}\s+(.+)$/gm)]
    .map(([, heading]) => stripMarkdownNoise(heading))
    .filter(heading => heading.length > 2 && heading.length <= 60 && !/^(?:table of contents|license|acknowledg|contributing)$/i.test(heading))
    .slice(0, 4);
}

function extractLeadParagraph(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return "";
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, "\n");
  for (const block of withoutCode.split(/\r?\n\s*\r?\n/)) {
    const line = stripMarkdownNoise(block);
    if (line.length >= 30 && !/^badge\b/i.test(line)) {
      return line.slice(0, 260);
    }
  }
  return "";
}

export function buildDeterministicReadmeFallback(fact, readmeMarkdown = "") {
  const slug = fact?.slug ?? "owner/repo";
  const name = fact?.display_slug ?? fact?.name ?? slug;
  const description = String(fact?.description ?? fact?.desc ?? "").trim();
  const lang = fact?.primary_language ?? fact?.lang ?? "";
  const topics = Array.isArray(fact?.topics) ? fact.topics.slice(0, 5) : [];
  const lead = extractLeadParagraph(readmeMarkdown);
  const commands = extractInstallCommands(readmeMarkdown);
  const headings = extractHeadings(readmeMarkdown);

  const coreSummary = description || lead || `${name} (${lang || "multi-language"} repository)`;
  const commandSummary = commands.length
    ? commands.join(" ; ")
    : `git clone https://github.com/${slug}.git`;
  const headingSummary = headings.length ? headings.join(", ") : (topics.join(", ") || lang || "open-source tooling");
  const topicText = topics.length ? topics.join(", ") : (lang || "general development");

  return {
    en: {
      goal: `${name}: ${coreSummary}`,
      usage: `Run or install via: ${commandSummary}`,
      pros: `Covers ${headingSummary}${lang ? ` with ${lang}` : ""}.`,
      cons: `Generated via deterministic extraction because live LLM enrichment was unavailable; verify exact flags and compatibility in ${slug}.`,
      fit: `Suited for developers evaluating ${topicText} workflows.`,
    },
    ko: {
      goal: `${name}: ${coreSummary}`,
      usage: `설치·실행 예시: ${commandSummary}`,
      pros: `${headingSummary} 영역을 다루며${lang ? ` ${lang} 기반으로 구현됨` : " 공개 저장소로 제공됨"}.`,
      cons: `클라우드 요약 API 미사용 상태에서 결정론적 추출로 생성되었으므로 세부 옵션은 ${slug} 원문에서 확인이 필요합니다.`,
      fit: `${topicText} 관련 도구나 워크플로를 찾는 개발자에게 적합합니다.`,
    },
    "zh-CN": {
      goal: `${name}: ${coreSummary}`,
      usage: `安装与运行命令示例: ${commandSummary}`,
      pros: `涵盖 ${headingSummary}${lang ? `，主要使用 ${lang}` : ""}。`,
      cons: `由于当前处于无 LLM 降级模式，此条目由元数据与 README 结构确定性提取生成，具体参数需核对 ${slug}。`,
      fit: `适合需要 ${topicText} 相关能力与参考实现的开发者。`,
    },
    es: {
      goal: `${name}: ${coreSummary}`,
      usage: `Instalación o ejecución: ${commandSummary}`,
      pros: `Abarca ${headingSummary}${lang ? ` implementado en ${lang}` : ""}.`,
      cons: `Resumen extraído de forma determinista sin API de LLM activa; conviene validar opciones y requisitos en ${slug}.`,
      fit: `Adecuado para desarrolladores que trabajan con ${topicText}.`,
    },
    ja: {
      goal: `${name}: ${coreSummary}`,
      usage: `導入・実行例: ${commandSummary}`,
      pros: `${headingSummary} を対象とし、${lang ? `${lang} で実装` : "オープンソースとして公開"}されています。`,
      cons: `LLM 要約 API が利用できない環境で決定論的に抽出したため、詳細な設定や前提条件は ${slug} の一次情報で確認が必要です。`,
      fit: `${topicText} に関連するツールや実装を探している開発者向けです。`,
    },
  };
}

function buildAnthropicPrompt(fact, readmeMarkdown) {
  const excerpt = typeof readmeMarkdown === "string" && readmeMarkdown
    ? readmeMarkdown.slice(0, README_PROMPT_CHAR_LIMIT)
    : "(README unavailable)";
  return [
    "Summarize this GitHub repository in 5 locales: en, ko, zh-CN, es, ja.",
    "Return ONLY valid JSON with top-level keys: en, ko, zh-CN, es, ja.",
    "Each locale object MUST contain non-empty string keys: goal, usage, pros, cons, fit.",
    "Do NOT write placeholders (TODO/TBD) and do NOT tell readers to 'check the README' — provide concrete facts, commands, benefits, trade-offs, and audience.",
    `Repository: ${fact.slug}`,
    `Description: ${fact.description ?? ""}`,
    `Language: ${fact.primary_language ?? ""}`,
    `Topics: ${(fact.topics ?? []).join(", ")}`,
    "README excerpt:",
    excerpt,
  ].join("\n");
}

function extractJsonPayload(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const raw = fenced ? fenced[1].trim() : trimmed;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("LLM response did not contain JSON object");
  return JSON.parse(raw.slice(start, end + 1));
}

function boundedRetryDelay(response, attempt) {
  const base = RETRY_DELAYS_MS[attempt] ?? 5000;
  const retryAfter = response?.headers?.get?.("retry-after");
  const headerMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(base, headerMs));
}

export async function requestAnthropicSummaries({
  fact,
  readmeMarkdown = "",
  apiKey,
  model,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  maxAttempts = 3,
} = {}) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is missing");
  const prompt = buildAnthropicPrompt(fact, readmeMarkdown);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          max_tokens: 2400,
          temperature: 0.2,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      if (attempt + 1 >= maxAttempts) throw error;
      await sleep(RETRY_DELAYS_MS[attempt] ?? 5000);
      continue;
    }

    if (response.status === 429 || response.status >= 500) {
      if (attempt + 1 >= maxAttempts) {
        throw new Error(`Anthropic API failed with HTTP ${response.status}`);
      }
      await sleep(boundedRetryDelay(response, attempt));
      continue;
    }

    if (!response.ok) {
      throw new Error(`Anthropic API rejected request with HTTP ${response.status}`);
    }

    const payload = await response.json();
    const text = Array.isArray(payload?.content)
      ? payload.content.filter(block => block?.type === "text").map(block => block.text).join("\n")
      : "";
    const parsed = extractJsonPayload(text);
    const normalized = {};
    for (const locale of SUMMARY_LOCALES) {
      const entry = parsed?.[locale];
      if (!entry || typeof entry !== "object") {
        throw new Error(`Anthropic response missing locale ${locale}`);
      }
      normalized[locale] = {};
      for (const field of SUMMARY_FIELDS) {
        normalized[locale][field] = String(entry[field] ?? "").trim();
      }
    }
    if (!validLocaleSummaries(normalized)) {
      throw new Error("Anthropic response failed summary quality validation");
    }
    return normalized;
  }
  throw new Error("Anthropic enrichment exhausted retries");
}

export async function enrichRepositorySummary({
  fact,
  readmeMarkdown = "",
  cache = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = () => new Date().toISOString(),
  qualityCheck = summaryQualityConfigured(env),
} = {}) {
  const key = String(fact?.slug ?? "").toLowerCase();
  const prior = cache?.[key] ?? null;
  const contentSha = fact?.readme_content_sha256 ?? null;

  if (prior && contentSha && prior.readme_content_sha256 === contentSha && validLocaleSummaries(prior.summaries)) {
    return {
      status: "retained",
      summaries: prior.summaries,
      cacheEntry: prior,
      fromCache: true,
    };
  }

  const apiKey = env?.ANTHROPIC_API_KEY?.trim();
  const model = resolveEnrichmentModel(env);
  if (apiKey) {
    try {
      const summaries = await requestAnthropicSummaries({
        fact,
        readmeMarkdown,
        apiKey,
        model,
        fetchImpl,
        sleep,
      });
      let qualityWarnings = [];
      if (qualityCheck) {
        const quality = await judgeSummaryQuality(fact.slug, summaries.en, { environment: env, fetchImpl });
        if (quality.status === "verified") {
          const findings = summaryQualityFindings(quality.probabilities);
          qualityWarnings = findings.warnings;
        }
      }
      const cacheEntry = {
        readme_content_sha256: contentSha,
        model,
        generated_at: now(),
        summaries,
      };
      return {
        status: "verified",
        summaries,
        cacheEntry,
        fromCache: false,
        qualityWarnings,
      };
    } catch (error) {
      if (prior && validLocaleSummaries(prior.summaries)) {
        return {
          status: "retained",
          summaries: prior.summaries,
          cacheEntry: prior,
          fromCache: true,
          fallbackReason: error?.message ?? String(error),
        };
      }
      return {
        status: "degraded",
        summaries: buildDeterministicReadmeFallback(fact, readmeMarkdown),
        cacheEntry: null,
        fromCache: false,
        fallbackReason: error?.message ?? String(error),
      };
    }
  }

  if (prior && validLocaleSummaries(prior.summaries)) {
    return {
      status: "retained",
      summaries: prior.summaries,
      cacheEntry: prior,
      fromCache: true,
      fallbackReason: "ANTHROPIC_API_KEY is not set",
    };
  }

  return {
    status: "degraded",
    summaries: buildDeterministicReadmeFallback(fact, readmeMarkdown),
    cacheEntry: null,
    fromCache: false,
    fallbackReason: "ANTHROPIC_API_KEY is not set",
  };
}
