import { GoogleGenAI } from "@google/genai";
import { normalizeProviderResult, errorResult } from "../normalize.js";
import { rethrowBudgetAuthorizationError, runBoundedProviderAttempts } from "../provider-budget.js";

/** Official replacement for shut-down gemini-2.0-flash (Google deprecations, shutdown 2026-06-01). */
export const GEMINI_DEFAULT_MODEL = "gemini-3.6-flash";
export const GEMINI_ALLOWED_MODELS = Object.freeze(["gemini-3.6-flash", "gemini-3.8-flash"]);

export function resolveGeminiModel(env = process.env) {
  const requested = String(env.GEMINI_MODEL || "").trim();
  if (!requested) return GEMINI_DEFAULT_MODEL;
  return GEMINI_ALLOWED_MODELS.includes(requested) ? requested : null;
}

export const GEMINI_MODEL = GEMINI_DEFAULT_MODEL;

const SYSTEM = `You are a shopping assistant. Recommend specific real brands/stores with brief reasons.
Use at most three numbered recommendations, one short sentence each. Keep the whole reply under 180 words including JSON. Do not invent recommendations.
After your recommendations, append a single JSON object (no markdown fence) with this shape:
{"brands":[{"name":"Brand","position":1,"recommended":true}],"citations":[]}`;

function readGeminiAnswer(response) {
  const candidates = response?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    const block = response?.promptFeedback?.blockReason;
    if (block) throw new Error(`gemini_blocked:${String(block).slice(0, 40)}`);
    throw new Error("gemini_missing_candidates");
  }
  const reason = candidates[0]?.finishReason;
  if (!reason) throw new Error("gemini_incomplete:missing_finish_reason");
  if (reason === "MAX_TOKENS") throw new Error("gemini_incomplete:MAX_TOKENS");
  if (reason !== "STOP") throw new Error(`gemini_blocked:${String(reason).slice(0, 40)}`);
  const text = typeof response?.text === "string" ? response.text.trim() : "";
  if (!text) throw new Error("gemini_empty_response");
  return text;
}

/**
 * Google Gemini provider via official @google/genai SDK (server-side only).
 * The default model is the documented gemini-2.0-flash replacement, gemini-3.6-flash.
 * GEMINI_MODEL may select gemini-3.8-flash. An unknown id fails closed.
 * The SDK's own retry loop is disabled; Agenticaso charges each authorized attempt.
 * @type {import("../types.js").AIProvider}
 */
export const geminiProvider = {
  id: "gemini",
  name: "Gemini",

  createClient(apiKey) {
    return new GoogleGenAI({ apiKey });
  },

  async runBuyerQuery(input) {
    const question = String(input?.buyerQuestion || "").trim();
    const brandName = String(input?.brandName || "").trim();
    const websiteUrl = String(input?.websiteUrl || "").trim();
    const started = Date.now();
    const apiKey = process.env.GEMINI_API_KEY;
    const model = resolveGeminiModel();

    if (!model) {
      return errorResult("gemini", String(process.env.GEMINI_MODEL || ""), question, "Gemini model is not configured.");
    }
    if (!apiKey) {
      return errorResult("gemini", model, question, "Missing GEMINI_API_KEY");
    }
    if (!question) {
      return errorResult("gemini", model, question, "buyerQuestion is required");
    }

    try {
      const answer = await runBoundedProviderAttempts(async ({ timeoutMs }) => {
        const ai = geminiProvider.createClient(apiKey);
        const config = {
          maxOutputTokens: 1024,
          thinkingConfig: { thinkingLevel: model === "gemini-3.8-flash" ? "LOW" : "MINIMAL" },
          abortSignal: AbortSignal.timeout(timeoutMs),
          httpOptions: {
            retryOptions: {
              attempts: 1,
            },
          },
        };
        if (model !== "gemini-3.8-flash") config.temperature = 0.3;
        const response = await ai.models.generateContent({
          model,
          contents: `${SYSTEM}\n\nBuyer question: ${question}`,
          config,
        });
        return readGeminiAnswer(response);
      });
      return normalizeProviderResult({
        provider: "gemini",
        model,
        question,
        answer,
        brandName,
        websiteUrl,
        latencyMs: Date.now() - started,
      });
    } catch (e) {
      rethrowBudgetAuthorizationError(e);
      const reason = ["AbortError", "TimeoutError"].includes(e?.name) || /operation was aborted/i.test(e?.message || "")
        ? "gemini_timeout"
        : Number(e?.status ?? e?.code) === 503 || /"code"\s*:\s*503\b/.test(e?.message || "")
          ? "gemini_unavailable:503"
          : e?.message || String(e);
      return errorResult("gemini", model, question, reason, Date.now() - started);
    }
  },
};

export default geminiProvider;
