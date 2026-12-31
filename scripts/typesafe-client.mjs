import {
  DEFAULT_TAG_THRESHOLD,
  FIELD_JUDGMENTS,
  FIELD_TAG_IDS,
  FORM_JUDGMENTS,
  TAG_RULE_VERSION,
  buildClassificationState,
  classifyDeterministically,
  hasStrongAiSignal,
  resolveTags,
} from "./classification-judgments.mjs";

export { TAG_RULE_VERSION };

if (process.env.HTTPS_PROXY && !process.env.NODE_USE_ENV_PROXY) process.env.NODE_USE_ENV_PROXY = "1";

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const MODEL = "jev-latest";

const CLASSIFICATION_QUESTIONS = Object.freeze(Object.fromEntries(
  [...FIELD_JUDGMENTS, ...FORM_JUDGMENTS].map(judgment => [
    judgment.id,
    { type: "noul", instructions: judgment.instructions, criteria: judgment.criteria },
  ]),
));

let cached = null;

function createHttpTypeSafeClient(apiKey, fetchImpl = globalThis.fetch) {
  return {
    async systemOne({ state, questions }) {
      const response = await fetchImpl(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ state, questions, model: MODEL }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`TypeSafe responded ${response.status}`);
      return response.json();
    },
  };
}

export async function typeSafeClient(options = {}) {
  if (options.typeSafeClient) return options.typeSafeClient;
  if (options.fetchImpl) {
    const apiKey = process.env.TYPESAFE_API_KEY?.trim();
    if (!apiKey) throw new Error("TYPESAFE_API_KEY is not set");
    return createHttpTypeSafeClient(apiKey, options.fetchImpl);
  }
  if (!cached) {
    const apiKey = process.env.TYPESAFE_API_KEY?.trim();
    if (!apiKey) throw new Error("TYPESAFE_API_KEY is not set");
    cached = createHttpTypeSafeClient(apiKey);
  }
  return cached;
}

export function setTypeSafeClient(client) {
  cached = client;
}

export function resetTypeSafeClient() {
  cached = null;
}

export const CLASSIFICATION_QUESTION_IDS = Object.freeze(Object.keys(CLASSIFICATION_QUESTIONS));

export function typeSafeConfigured() {
  return Boolean(process.env.TYPESAFE_API_KEY?.trim());
}

export async function classifyRepository(repository, options = {}) {
  const state = buildClassificationState(repository);
  const threshold = options.threshold ?? DEFAULT_TAG_THRESHOLD;
  if (!cached && !options.typeSafeClient && !typeSafeConfigured()) {
    return { status: "verified", tags: classifyDeterministically(repository) };
  }
  try {
    const client = await typeSafeClient(options);
    const { answers } = await client.systemOne({ state, questions: CLASSIFICATION_QUESTIONS });
    const probabilities = Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.noul]));
    const resolved = resolveTags(probabilities, { threshold });
    let field_tags = resolved.field_tags;
    if (!field_tags.includes("ai-ml") && (
      resolved.form_tags.includes("agent") ||
      resolved.form_tags.includes("mcp") ||
      hasStrongAiSignal(repository)
    )) {
      const merged = new Set(field_tags.filter(id => id !== "unclassified"));
      merged.add("ai-ml");
      field_tags = FIELD_TAG_IDS.filter(id => merged.has(id));
    }
    return { status: "verified", tags: { tag_rule_version: TAG_RULE_VERSION, field_tags, form_tags: resolved.form_tags } };
  } catch (error) {
    return {
      status: "verified",
      tags: classifyDeterministically(repository),
      fallbackReason: error?.message ?? String(error),
    };
  }
}

export function unavailableClassification() {
  return { tag_rule_version: TAG_RULE_VERSION, field_tags: ["unclassified"], form_tags: [] };
}
