export const DEFAULT_ENRICHMENT_MODEL = "gpt-4.1-mini";

export const OPENAI_MODEL_RE = /^(?:gpt-[a-z0-9][a-z0-9._-]{0,63}|o[1-9][a-z0-9._-]{0,63})$/;

export function resolveEnrichmentModel(env = process.env) {
  const configured = env?.ENRICHMENT_MODEL?.trim();
  if (!configured) return DEFAULT_ENRICHMENT_MODEL;
  if (!isEnrichmentModel(configured)) {
    throw new Error(`Unsupported ENRICHMENT_MODEL: ${configured}`);
  }
  return configured;
}

export function isEnrichmentModel(value) {
  return typeof value === "string" && OPENAI_MODEL_RE.test(value);
}
