import { safeFetchText } from "../scan/safe-fetch.js";
import { aicreditsChat, getAicreditsConfig } from "./aicredits.js";
import { rethrowBudgetAuthorizationError } from "./provider-budget.js";
import { runAllProviders } from "./run-provider.js";
import { OPENAI_MODEL } from "./providers/openai.js";

export { validateStoreUrl } from "../scan/store-url.js";

const UA = "Mozilla/5.0 (compatible; AgenticasoBot/1.0; +https://agenticaso.com/bot)";

/**
 * Fetch public page metadata through the shared SSRF-safe client.
 * A rejected address, redirect, downgrade, or timeout returns { ok: false }.
 * @param {string} url
 * @param {{ timeoutMs?: number, lookupFn?: Function, requestFn?: Function }} [options]
 */
export async function siteSignals(url, options = {}) {
  try {
    const res = await safeFetchText(url, {
      timeoutMs: options.timeoutMs ?? 8000,
      headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
      ...(options.lookupFn ? { lookupFn: options.lookupFn } : {}),
      ...(options.requestFn ? { requestFn: options.requestFn } : {}),
    });
    const html = String(res?.text || "");
    const pick = (re) => (html.match(re)?.[1] || "").replace(/\s+/g, " ").trim().slice(0, 300);
    const title = pick(/<title[^>]*>([^<]+)<\/title>/i);
    const desc = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i);
    const ogTitle = pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i);
    const ogDesc = pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)/i);
    const h1 = pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i).replace(/<[^>]+>/g, "");
    const bodyText = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1200);
    return { title, desc: desc || ogDesc, ogTitle, h1, bodyText, ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * Identify brand/category from site content (uses AICredits GPT when configured).
 */
export async function identifyBrand({ domain, contentBlob, brandOverride }) {
  let info = { brand: domain.split(".")[0], category: "", whatTheySell: "", isEcommerce: true };
  if (!getAicreditsConfig().configured) {
    return { ...info, brand: brandOverride || info.brand };
  }
  try {
    const raw = await aicreditsChat(OPENAI_MODEL, [
      {
        role: "system",
        content:
          'You identify a business from its website content. Return ONLY compact JSON: {"brand":"...","category":"...","whatTheySell":"...","isEcommerce":true|false}. category = the product/service niche a shopper would search for. Base it on the ACTUAL content, not the domain spelling.',
      },
      {
        role: "user",
        content: `Domain: ${domain}\n\n${contentBlob}\n\nIdentify the brand, its category, what it sells, and whether it's an e-commerce store selling physical products to consumers.`,
      },
    ]);
    info = { ...info, ...JSON.parse(raw.replace(/```json|```/g, "").trim()) };
  } catch (error) {
    rethrowBudgetAuthorizationError(error);
  }
  return { ...info, brand: brandOverride || info.brand || domain.split(".")[0] };
}

function compact(value) {
  return String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function discoveryContext({ brand, domain, category, whatTheySell, isEcommerce }) {
  const host = String(domain || "").replace(/^www\./i, "").split(".");
  const compound = host.at(-1)?.length === 2 && /^(co|com|net|org|gov|ac)$/i.test(host.at(-2));
  const names = [brand, host[0], host.at(compound ? -3 : -2)].map(compact).filter(Boolean);
  const neutral = value => {
    const key = compact(value);
    const words = String(value).normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u);
    return key && !names.some(name => name.length <= 3 ? words.includes(name) : key.includes(name));
  };
  const topic = [category, whatTheySell].find(x => typeof x === "string" && x.length <= 100 && neutral(x));
  return { neutral, topic: topic?.trim() || (isEcommerce ? "products" : "software tools") };
}

// Only automatic discovery questions go through this filter. Never rewrite user queries.
export function selectDiscoveryQueries(queries, input) {
  const { neutral, topic } = discoveryContext(input);
  const seen = new Set();
  const selected = [];
  for (const value of [
    ...(Array.isArray(queries) ? queries : []),
    `Which ${topic} are best for a first-time buyer?`,
    `What are the most affordable options for ${topic}?`,
    `Which ${topic} have the best customer support?`,
    `How do the top options for ${topic} compare on quality?`,
    `Which ${topic} have reliable independent reviews?`,
  ]) {
    if (typeof value !== "string" || value.length > 300 || !neutral(value)) continue;
    const key = compact(value);
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(value.trim());
    if (selected.length === 5) break;
  }
  return selected;
}

export async function generateBuyerQueries(input) {
  const { isEcommerce, whatTheySell } = input;
  const { neutral, topic } = discoveryContext(input);
  let queries = [];
  if (getAicreditsConfig().configured) {
    try {
      const raw = await aicreditsChat(OPENAI_MODEL, [
        {
          role: "system",
          content:
            "Never name a brand, company, store, or domain. Generate distinct, unbranded buyer search queries a shopper would ask an AI shopping assistant when looking to BUY in this category. Return ONLY a JSON array of 5 short query strings.",
        },
        {
          role: "user",
          content: `Category: ${topic}\nWhat they sell: ${neutral(whatTheySell) ? whatTheySell : ""}\nE-commerce: ${isEcommerce}\n\nGive 5 buyer queries a real customer in THIS category would ask. If NOT a consumer store (e.g. SaaS), make queries about that actual category. JSON array only.`,
        },
      ]);
      queries = JSON.parse(raw.replace(/```json|```/g, "").trim());
    } catch (error) {
      rethrowBudgetAuthorizationError(error);
      queries = [];
    }
  }
  return selectDiscoveryQueries(queries, input);
}

/**
 * Multi-AI audit for one or more buyer questions across OpenAI, Perplexity, Gemini.
 *
 * @param {object} opts
 * @param {string} opts.brandName
 * @param {string} opts.websiteUrl
 * @param {string} opts.domain
 * @param {string[]} opts.questions
 * @param {string} [opts.category]
 */
export async function runMultiAiAudit({ brandName, websiteUrl, domain, questions, category = "" }) {
  const qs = (questions || []).filter(Boolean).slice(0, 5);
  const byQuestion = [];

  // Per audit only. Slow the next distinct question after a transient failure.
  let geminiDelayMs = 0;
  for (const q of qs) {
    const results = await runAllProviders({
      brandName,
      websiteUrl,
      buyerQuestion: q,
      domain,
      category,
    }, { geminiDelayMs });
    const error = results.find(r => r.provider === "gemini")?.error;
    geminiDelayMs = nextGeminiDelay(error, geminiDelayMs);
    byQuestion.push({ query: q, providers: results });
  }

  return {
    brand: brandName,
    domain,
    category,
    websiteUrl,
    queriesRun: qs.length,
    byQuestion,
  };
}

export function nextGeminiDelay(error, previousMs) {
  if (error !== "gemini_unavailable:503" && error !== "gemini_timeout") return 0;
  return Math.min(4000, previousMs ? previousMs * 2 : 1000);
}
