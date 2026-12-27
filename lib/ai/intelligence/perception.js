/**
 * Deterministic AI perception gap (Phase 2).
 * Keyword/phrase extraction only — no LLM claims.
 *
 * Theme extractor interface is isolated so a future LLM provider can plug in
 * without changing callers.
 */

/** @typedef {{ extractThemes: (text: string) => string[] }} ThemeExtractor */

const THEME_PHRASES = [
  "organic", "natural", "premium", "affordable", "cheap", "luxury", "handmade",
  "sustainable", "eco-friendly", "vegan", "gluten-free", "cruelty-free", "ayurvedic",
  "herbal", "fast delivery", "free shipping", "same day", "made in india", "local",
  "artisan", "artisanal", "custom", "personalized", "durable", "waterproof",
  "lightweight", "wireless", "bluetooth", "skin care", "skincare", "hair care",
  "haircare", "protein", "vitamin", "supplement", "fitness", "wellness", "beauty",
  "fashion", "ethnic wear", "kids", "baby", "pet", "gourmet", "spice", "tea",
  "coffee", "chocolate", "jewelry", "jewellery", "furniture", "home decor",
];

// The fixed vocabulary contains only letters, spaces and hyphens.
const themePatterns = THEME_PHRASES.map((phrase) => [
  phrase,
  new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])${phrase}(?![\p{L}\p{M}\p{N}_])`, "iu"),
]);

/** @type {ThemeExtractor} */
export const deterministicThemeExtractor = {
  extractThemes(text) {
    const normalized = String(text || "").replace(/\s+/g, " ");
    return themePatterns.filter(([, pattern]) => pattern.test(normalized))
      .map(([phrase]) => phrase).sort();
  },
};

/**
 * @param {object} opts
 * @param {string} [opts.brandDescription]
 * @param {string} [opts.category]
 * @param {string} [opts.whatTheySell]
 * @param {string[]} [opts.buyerQuestions]
 * @param {Array<{ providers?: Array<{ answer?: string, error?: string|null }> }>} [opts.byQuestion]
 * @param {ThemeExtractor} [opts.extractor]
 */
export function computePerceptionGap({
  brandDescription = "",
  category = "",
  whatTheySell = "",
  buyerQuestions = [],
  byQuestion = [],
  extractor = deterministicThemeExtractor,
} = {}) {
  const brandText = [brandDescription, category, whatTheySell, ...(buyerQuestions || [])]
    .filter(Boolean)
    .join(" ");

  const aiText = [];
  for (const row of byQuestion || []) {
    for (const p of row.providers || []) {
      if (p && !p.error && p.answer) aiText.push(p.answer);
    }
  }

  const brandThemes = extractor.extractThemes(brandText);
  const aiThemes = extractor.extractThemes(aiText.join(". "));

  const brandSet = new Set(brandThemes);
  const aiSet = new Set(aiThemes);

  const missingThemes = brandThemes.filter((t) => !aiSet.has(t));
  const unexpectedThemes = aiThemes.filter((t) => !brandSet.has(t));

  return {
    brandThemes,
    aiThemes,
    missingThemes,
    unexpectedThemes,
    method: "deterministic_keywords",
    note: "Theme lists are keyword-based heuristics, not LLM judgments.",
  };
}
