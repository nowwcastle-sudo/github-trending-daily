import { resolveEnrichmentModel } from "./enrichment-models.mjs";
import { judgeSummaryQuality, summaryQualityConfigured, summaryQualityFindings } from "./summary-quality.mjs";

export const SUMMARY_LOCALES = Object.freeze(["en", "ko", "zh-CN", "es", "ja"]);
export const SUMMARY_FIELDS = Object.freeze(["goal", "usage", "pros", "cons", "fit"]);
const OPENAI_CHAT_COMPLETIONS_URL = "https://api.openai.com/v1/chat/completions";
const OPENAI_MAX_COMPLETION_TOKENS = 8192;
const OPENAI_TIMEOUT_MS = 90_000;
const REASONING_MODEL_RE = /^(?:o[1-9]|gpt-5)/;
const SYSTEMIC_QUOTA_RE = /(?:insufficient_quota|billing_hard_limit_reached)/i;
const RETRY_DELAYS_MS = Object.freeze([1500, 5000]);
const MAX_RETRY_AFTER_MS = 30_000;
const README_PROMPT_CHAR_LIMIT = 14_000;

const PLACEHOLDER_TOKEN_RE = /\b(?:TODO|TBD)\b/;
const GENERIC_PHRASE_PATTERNS = Object.freeze([
  /\bplaceholder\b/i,
  /\b(?:check(?:\s+out)?|refer\s+to|see|consult|read|visit)\b\s+(?:the\s+)?(?:(?:upstream|official|project|full|detailed)\s+)*(?:README|documentation|docs|project\s+site)\b/i,
  /README(?:를|에서|\s*원문을)?\s*(?:확인|참고|참조)|(?:공식|프로젝트|상세|전체)?\s*문서를\s*(?:확인|참고|참조)|확인\s*필요|자동\s*요약/,
  /(?:请|需|建议|可)(?:查看|参考|参阅|详见|请看)\s*(?:官方|项目|完整|详细)?\s*(?:README|文档|说明)|(?:查看|参阅|详见|请看)\s*(?:官方|项目|完整|详细)?\s*(?:README|文档|说明)/i,
  /\b(?:consulta|consulte|consultar|revisa|revise|revisar|ver|véase|refiérase|referirse)\b\s+(?:el\s+|al\s+|la\s+)?(?:README|documentación(?:\s+(?:oficial|completa|del\s+proyecto))?)\b/i,
  /README\s*(?:を|で)?(?:確認|参照|ご覧)|(?:公式|詳細|プロジェクト)?\s*ドキュメント\s*(?:を|で)?(?:確認|参照|ご覧)/,
]);

const INSTALL_COMMAND_MAX_LENGTH = 160;
const INSTALL_CODE_BLOCK_RE = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;
const INSTALL_CODE_LANG_RE = /^(?:sh|bash|zsh|shell|console|pwsh|powershell)?$/i;
const INSTALL_COMMAND_RE = /^(?:\/plugin(?=\s|$)|(?:npm|npx|pnpm|yarn|bun|pip|pip3|uv|uvx|poetry|cargo|go\s+install|go\s+run|brew|docker|git\s+clone|curl|irm|winget|choco|apt|helm|kubectl|cmake|make|python|node|claude|gemini)\b)/i;

const FALLBACK_NOUNS = Object.freeze({
  en: { repo: "software repository", tooling: "open-source tooling", workflow: "general development" },
  ko: { repo: "오픈소스 저장소", tooling: "오픈소스 도구", workflow: "일반 소프트웨어 개발" },
  "zh-CN": { repo: "开源代码仓库", tooling: "开源工具", workflow: "通用软件开发" },
  es: { repo: "repositorio de código abierto", tooling: "herramientas de código abierto", workflow: "desarrollo general" },
  ja: { repo: "オープンソースリポジトリ", tooling: "オープンソースツール", workflow: "一般的なソフトウェア開発" },
});

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function isPlaceholderOrGenericText(text) {
  const value = String(text ?? "");
  return PLACEHOLDER_TOKEN_RE.test(value) || GENERIC_PHRASE_PATTERNS.some(pattern => pattern.test(value));
}

export function detectSummaryDefects(summaries) {
  const defects = [];
  const validRoot = Boolean(summaries) && !Array.isArray(summaries) && typeof summaries === "object";
  for (const locale of SUMMARY_LOCALES) {
    const entry = validRoot ? summaries[locale] : null;
    const validEntry = Boolean(entry) && !Array.isArray(entry) && typeof entry === "object";
    for (const field of SUMMARY_FIELDS) {
      const value = validEntry ? entry[field] : undefined;
      if (typeof value !== "string" || value.trim().length === 0) {
        defects.push({
          code: "INVALID_SCHEMA",
          locale,
          field,
          message: `Missing or empty ${locale}.${field}`,
        });
      } else if (isPlaceholderOrGenericText(value)) {
        defects.push({
          code: "GENERIC_OR_PLACEHOLDER",
          locale,
          field,
          message: `Summary bundle contains a generic or placeholder ${locale}.${field}`,
        });
      }
    }
  }
  return defects;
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
    && SUMMARY_LOCALES.every(locale => validSummaryFields(value[locale]))
    && detectSummaryDefects(value).length === 0;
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

function normalizeInstallCommand(rawLine) {
  if (typeof rawLine !== "string" || /[\r\n]/.test(rawLine)) return null;
  let line = rawLine.trim().replace(/^(?:\$|>)\s+/, "").trim();
  if (!line || line.startsWith("#") || line.startsWith("//") || /\\\s*$/.test(line)) return null;
  line = line.replace(/\s+#.*$/, "").trim();
  if (!line || /\\\s*$/.test(line) || line.length > INSTALL_COMMAND_MAX_LENGTH) return null;
  return INSTALL_COMMAND_RE.test(line) ? line : null;
}

export function extractInstallCommands(markdown, limit = 2) {
  if (typeof markdown !== "string" || !markdown.trim() || !Number.isInteger(limit) || limit <= 0) return [];
  const commands = [];
  for (const [, info, block] of markdown.matchAll(INSTALL_CODE_BLOCK_RE)) {
    const langTag = info.trim().split(/\s+/)[0] ?? "";
    if (!INSTALL_CODE_LANG_RE.test(langTag)) continue;
    let inContinuation = false;
    for (const rawLine of block.split(/\r?\n/)) {
      const hasLineContinuation = /\\\s*(?:#.*)?$/.test(rawLine);
      if (inContinuation) {
        inContinuation = hasLineContinuation;
        continue;
      }
      if (hasLineContinuation) {
        inContinuation = true;
        continue;
      }
      const command = normalizeInstallCommand(rawLine);
      if (command && !commands.includes(command)) {
        commands.push(command);
        if (commands.length >= limit) return commands;
      }
    }
  }
  return commands;
}

export function extractInstallCommand(readmeMarkdown) {
  return extractInstallCommands(readmeMarkdown, 1)[0] ?? null;
}

export function extractInstallCommandFromUsage(usageText) {
  if (typeof usageText !== "string" || !usageText.trim()) return null;
  for (const [, span] of usageText.matchAll(/`([^`]+)`/g)) {
    const command = normalizeInstallCommand(span);
    if (command) return command;
  }
  return null;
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
  const lang = String(fact?.primary_language ?? fact?.lang ?? "").trim();
  const topics = Array.isArray(fact?.topics) ? fact.topics.slice(0, 5) : [];
  const lead = extractLeadParagraph(readmeMarkdown);
  const commands = extractInstallCommands(readmeMarkdown, 2);
  const headings = extractHeadings(readmeMarkdown);

  const summaryFor = locale => description || lead || `${name} (${lang || FALLBACK_NOUNS[locale].repo})`;
  const headingFor = locale => (headings.length ? headings.join(", ") : (topics.join(", ") || lang || FALLBACK_NOUNS[locale].tooling));
  const topicFor = locale => (topics.length ? topics.join(", ") : (lang || FALLBACK_NOUNS[locale].workflow));
  const hasCommands = commands.length > 0;
  const commandSummary = hasCommands ? commands.join(" ; ") : `git clone https://github.com/${slug}.git`;

  return {
    en: {
      goal: `${name}: ${summaryFor("en")}`,
      usage: hasCommands ? `Run or install via: ${commandSummary}` : `Clone the repository with: ${commandSummary}`,
      pros: `Covers ${headingFor("en")}${lang ? ` with ${lang}` : ""}.`,
      cons: `Summarized deterministically from repository metadata while live LLM review was unavailable; runtime flags and environment prerequisites may require validation against ${slug}.`,
      fit: `May suit developers evaluating ${topicFor("en")} workflows.`,
    },
    ko: {
      goal: `${name}: ${summaryFor("ko")}`,
      usage: hasCommands ? `설치 또는 실행 명령: ${commandSummary}` : `저장소 복제 명령: ${commandSummary}`,
      pros: `${headingFor("ko")} 영역을 다루며${lang ? ` ${lang} 기반으로 구현되었습니다` : " 공개 저장소로 제공됩니다"}.`,
      cons: `실시간 LLM 요약 없이 저장소 메타데이터에서 결정론적으로 추출되었으므로, 세부 실행 옵션과 환경 제약은 ${slug}의 실제 설정에서 다를 가능성이 있습니다.`,
      fit: `${topicFor("ko")} 관련 도구나 워크플로를 검토하는 개발자에게 적합할 수 있습니다.`,
    },
    "zh-CN": {
      goal: `${name}: ${summaryFor("zh-CN")}`,
      usage: hasCommands ? `安装或运行命令: ${commandSummary}` : `克隆仓库命令: ${commandSummary}`,
      pros: `涵盖 ${headingFor("zh-CN")}${lang ? `，主要采用 ${lang} 实现` : ""}。`,
      cons: `当前在无实时 LLM 摘要的情况下由仓库元数据确定性提取生成，具体的运行参数与环境前提条件可能因 ${slug} 的实际配置而异。`,
      fit: `可能适合正在评估 ${topicFor("zh-CN")} 相关工具或工作流的开发者。`,
    },
    es: {
      goal: `${name}: ${summaryFor("es")}`,
      usage: hasCommands ? `Instalación o ejecución: ${commandSummary}` : `Clonar el repositorio con: ${commandSummary}`,
      pros: `Abarca ${headingFor("es")}${lang ? ` implementado en ${lang}` : ""}.`,
      cons: `Resumido de forma determinista a partir de metadatos sin análisis LLM activo; las opciones de ejecución y requisitos del entorno pueden variar según la configuración de ${slug}.`,
      fit: `Puede resultar adecuado para desarrolladores que evalúan flujos de trabajo de ${topicFor("es")}.`,
    },
    ja: {
      goal: `${name}: ${summaryFor("ja")}`,
      usage: hasCommands ? `導入または実行コマンド: ${commandSummary}` : `リポジトリのクローン: ${commandSummary}`,
      pros: `${headingFor("ja")} 領域を対象とし、${lang ? `${lang} で実装` : "オープンソースとして公開"}されています。`,
      cons: `ライブ LLM 要約が利用できないためリポジトリのメタデータから決定論的に抽出されており、詳細な実行オプションや環境要件は ${slug} の構成によって異なる可能性があります。`,
      fit: `${topicFor("ja")} 関連のツールやワークフローを検討している開発者に適している可能性があります。`,
    },
  };
}

export function buildOpenAiPrompt(fact, readmeMarkdown = "", { correctionFeedback = [] } = {}) {
  const excerpt = typeof readmeMarkdown === "string" && readmeMarkdown
    ? readmeMarkdown.slice(0, README_PROMPT_CHAR_LIMIT)
    : "(README unavailable)";
  const lines = [
    "Summarize this GitHub repository in 5 locales: en, ko, zh-CN, es, ja.",
    "Return ONLY valid JSON with top-level keys: en, ko, zh-CN, es, ja.",
    "Each locale object MUST contain non-empty string keys: goal, usage, pros, cons, fit.",
    "Strict source-binding: base goal, usage, pros, cons, and fit strictly on explicit commands, architecture, numbers, versions, and constraints present in the repository metadata and README excerpt. Include concrete install/run commands in usage when present.",
    "Mandatory cautious hedging on inferred cons & fit: whenever limitations (cons) or target audience (fit) are inferred rather than explicitly documented in the README, use locale-specific cautious qualifiers:",
    "- en: may / might / appears / likely",
    "- ko: 수 있습니다 / 가능성 / 보입니다",
    "- zh-CN: 可能 / 或许 / 似乎",
    "- es: puede / podría / parece",
    "- ja: 可能性があります / かもしれません / 思われます",
    "Ban deferrals & placeholders in ALL 5 locales: do NOT write TODO/TBD/placeholder, and strictly forbid telling readers to check, refer to, or consult the README or documentation (en: check/refer to/see/consult README or docs; ko: README 확인/참고; zh-CN: 请查看/参考文档; es: consulta/revisa el README/documentación; ja: READMEを確認/参照). Provide concrete facts, commands, benefits, trade-offs, and audience directly.",
    "Concise valid JSON: keep every field concise and information-dense (1-2 sentences, <= 320 characters per field) and strictly JSON-escape any internal double quotes or backslashes inside commands.",
    `Repository: ${fact?.slug ?? ""}`,
    `Description: ${fact?.description ?? ""}`,
    `Language: ${fact?.primary_language ?? ""}`,
    `Topics: ${(fact?.topics ?? []).join(", ")}`,
    "README excerpt:",
    excerpt,
  ];
  if (Array.isArray(correctionFeedback) && correctionFeedback.length > 0) {
    lines.push("Previous attempt defects (fix ALL of these before returning JSON):");
    for (const item of correctionFeedback) {
      lines.push(`- ${item}`);
    }
  }
  return lines.join("\n");
}

function extractJsonPayload(text, finishReason = null) {
  if (finishReason === "length") {
    const truncatedError = new Error("LLM JSON output truncated at max_completion_tokens");
    truncatedError.retryableFormatError = true;
    throw truncatedError;
  }
  const trimmed = String(text ?? "").trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const raw = fenced ? fenced[1].trim() : trimmed;
  const start = raw.indexOf("{");
  if (start < 0) {
    throw new Error("LLM response did not contain JSON object");
  }
  const end = raw.lastIndexOf("}");
  if (end <= start) {
    const incompleteError = new Error("LLM JSON object was incomplete");
    incompleteError.retryableFormatError = true;
    throw incompleteError;
  }
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (parseError) {
    const syntaxError = new Error(`Invalid JSON in LLM response: ${parseError?.message ?? String(parseError)}`);
    syntaxError.retryableFormatError = true;
    throw syntaxError;
  }
}

function boundedRetryDelay(response, attempt) {
  const base = RETRY_DELAYS_MS[attempt] ?? 5000;
  const retryAfter = response?.headers?.get?.("retry-after");
  const headerMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(base, headerMs));
}

function isSystemicOpenAiError(status, bodyText = "") {
  if (status === 401 || status === 402 || status === 403) return true;
  if (status === 429 && SYSTEMIC_QUOTA_RE.test(bodyText)) return true;
  return false;
}

export async function requestOpenAiSummaries({
  fact,
  readmeMarkdown = "",
  apiKey,
  model,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  maxAttempts = 3,
  correctionFeedback = [],
  validateBundle = true,
} = {}) {
  if (!apiKey) throw new Error("OPENAI_API_KEY is missing");
  const prompt = buildOpenAiPrompt(fact, readmeMarkdown, { correctionFeedback });
  const requestBody = {
    model,
    max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: "You are a technical software documentation summarizer. Respond ONLY with a valid JSON object matching the requested schema.",
      },
      { role: "user", content: prompt },
    ],
  };
  if (!REASONING_MODEL_RE.test(String(model ?? ""))) {
    requestBody.temperature = 0.2;
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(OPENAI_CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt + 1 >= maxAttempts) throw error;
      await sleep(RETRY_DELAYS_MS[attempt] ?? 5000);
      continue;
    }

    if (!response.ok) {
      const errorText = typeof response.text === "function"
        ? await response.text().catch(() => "")
        : "";
      if (isSystemicOpenAiError(response.status, errorText)) {
        const quotaMatch = SYSTEMIC_QUOTA_RE.exec(errorText);
        const detail = quotaMatch ? ` (${quotaMatch[0]})` : "";
        const systemicError = new Error(`OpenAI API systemic error: HTTP ${response.status}${detail}`);
        systemicError.systemic = true;
        throw systemicError;
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt + 1 >= maxAttempts) {
          throw new Error(`OpenAI API failed with HTTP ${response.status}`);
        }
        await sleep(boundedRetryDelay(response, attempt));
        continue;
      }
      throw new Error(`OpenAI API rejected request with HTTP ${response.status}`);
    }

    const payload = await response.json();
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    const rawContent = choice?.message?.content;
    const text = typeof rawContent === "string"
      ? rawContent
      : (Array.isArray(rawContent)
        ? rawContent.filter(part => part?.type === "text" || typeof part?.text === "string").map(part => part.text).join("\n")
        : "");
    const parsed = extractJsonPayload(text, choice?.finish_reason ?? null);
    const normalized = {};
    for (const locale of SUMMARY_LOCALES) {
      const entry = parsed?.[locale];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        if (validateBundle) throw new Error(`OpenAI response missing locale ${locale}`);
        normalized[locale] = Object.fromEntries(SUMMARY_FIELDS.map(field => [field, ""]));
        continue;
      }
      normalized[locale] = {};
      for (const field of SUMMARY_FIELDS) {
        normalized[locale][field] = typeof entry[field] === "string" ? entry[field].trim() : "";
      }
    }
    if (validateBundle && !validLocaleSummaries(normalized)) {
      throw new Error("OpenAI response failed summary quality validation");
    }
    return normalized;
  }
  throw new Error("OpenAI enrichment exhausted retries");
}

function formatCorrectionFeedback(defects) {
  return defects.map(defect => {
    const judgment = defect.judgment
      ? ` (${defect.judgment.question}=${defect.judgment.probability})`
      : "";
    return `[${defect.locale}.${defect.field}] ${defect.code}: ${defect.message}${judgment}`;
  });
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
  maxCorrectionRetries = 3,
  circuitBreaker = null,
} = {}) {
  const key = String(fact?.slug ?? "").toLowerCase();
  const prior = cache?.[key] ?? null;
  const contentSha = fact?.readme_content_sha256 ?? null;
  const hasValidPrior = Boolean(prior && validLocaleSummaries(prior.summaries));

  if (hasValidPrior && contentSha && prior.readme_content_sha256 === contentSha) {
    return {
      status: "retained",
      summaries: prior.summaries,
      cacheEntry: prior,
      fromCache: true,
    };
  }

  const apiKey = env?.OPENAI_API_KEY?.trim();
  const model = resolveEnrichmentModel(env);
  if (apiKey && circuitBreaker?.tripped) {
    const reason = circuitBreaker.reason || "OpenAI circuit breaker tripped";
    if (hasValidPrior) {
      return {
        status: "retained",
        summaries: prior.summaries,
        cacheEntry: prior,
        fromCache: true,
        fallbackReason: reason,
        systemicError: true,
      };
    }
    return {
      status: "degraded",
      summaries: buildDeterministicReadmeFallback(fact, readmeMarkdown),
      cacheEntry: null,
      fromCache: false,
      fallbackReason: reason,
      systemicError: true,
    };
  }
  if (apiKey) {
    const totalAttempts = 1 + Math.max(0, maxCorrectionRetries);
    let correctionFeedback = [];
    let lastDefects = [];
    try {
      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        let summaries;
        try {
          summaries = await requestOpenAiSummaries({
            fact,
            readmeMarkdown,
            apiKey,
            model,
            fetchImpl,
            sleep,
            correctionFeedback,
            validateBundle: false,
          });
        } catch (requestError) {
          if (requestError?.retryableFormatError && attempt + 1 < totalAttempts) {
            lastDefects = [{
              code: "INVALID_JSON_FORMAT",
              locale: "all",
              field: "json",
              message: requestError.message,
            }];
            correctionFeedback = [
              `[all.json] INVALID_JSON_FORMAT: ${requestError.message}. Keep every field <= 280 characters and strictly JSON-escape all internal double quotes and backslashes.`,
            ];
            continue;
          }
          throw requestError;
        }
        const deterministicDefects = detectSummaryDefects(summaries);
        let qualityDefects = [];
        let qualityWarnings = [];
        if (qualityCheck && !deterministicDefects.some(defect => defect.locale === "en")) {
          const quality = await judgeSummaryQuality(fact.slug, summaries.en, { environment: env, fetchImpl });
          if (quality.status === "verified") {
            const findings = summaryQualityFindings(quality.probabilities, { inferenceFields: ["cons", "fit"] });
            qualityDefects = findings.defects;
            qualityWarnings = findings.warnings;
          }
        }
        const attemptDefects = [...deterministicDefects, ...qualityDefects];
        if (attemptDefects.length === 0) {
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
        }
        lastDefects = attemptDefects;
        correctionFeedback = formatCorrectionFeedback(attemptDefects);
      }

      const fallbackReason = `Summary quality gate rejected output after ${totalAttempts} attempts: ${lastDefects.map(d => `${d.locale}.${d.field}:${d.code}`).join(", ")}`;
      if (hasValidPrior) {
        return {
          status: "retained",
          summaries: prior.summaries,
          cacheEntry: prior,
          fromCache: true,
          fallbackReason,
        };
      }
      return {
        status: "degraded",
        summaries: buildDeterministicReadmeFallback(fact, readmeMarkdown),
        cacheEntry: null,
        fromCache: false,
        defects: lastDefects,
        fallbackReason,
      };
    } catch (error) {
      const systemic = error?.systemic === true;
      if (systemic && circuitBreaker && typeof circuitBreaker === "object") {
        circuitBreaker.tripped = true;
        circuitBreaker.reason = error?.message ?? String(error);
      }
      if (hasValidPrior) {
        return {
          status: "retained",
          summaries: prior.summaries,
          cacheEntry: prior,
          fromCache: true,
          fallbackReason: error?.message ?? String(error),
          ...(systemic ? { systemicError: true } : {}),
        };
      }
      return {
        status: "degraded",
        summaries: buildDeterministicReadmeFallback(fact, readmeMarkdown),
        cacheEntry: null,
        fromCache: false,
        fallbackReason: error?.message ?? String(error),
        ...(systemic ? { systemicError: true } : {}),
      };
    }
  }

  if (hasValidPrior) {
    return {
      status: "retained",
      summaries: prior.summaries,
      cacheEntry: prior,
      fromCache: true,
      fallbackReason: "OPENAI_API_KEY is not set",
    };
  }

  return {
    status: "degraded",
    summaries: buildDeterministicReadmeFallback(fact, readmeMarkdown),
    cacheEntry: null,
    fromCache: false,
    fallbackReason: "OPENAI_API_KEY is not set",
  };
}
