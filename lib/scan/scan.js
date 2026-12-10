import { parsePublicHttpUrl, safeFetchText } from "./safe-fetch.js";
import {
  commerceProtocolFrom,
  isHtmlDocument,
  isSitemapDocument,
  isUsableLlms,
  mergeSchema,
  pickProductUrl,
  sitemapUrlsFromRobots,
} from "./signals.js";

/**
 * Agent-readiness scanner (Engine 1).
 * Response shape matches the homepage Report component.
 * `revenue` is intentionally omitted: the old gap×1.4 figure was not a measurement.
 */

export const AI_BOTS = [
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-Web",
  "PerplexityBot",
  "Perplexity-User",
  "Google-Extended",
  "Amazonbot",
  "CCBot",
];

const UA = "Mozilla/5.0 (compatible; AgenticasoBot/1.0; +https://agenticaso.com/bot)";
const CORE_BUDGET_MS = 22000;

async function fetchText(url, ms = 7000) {
  try {
    return await safeFetchText(url, {
      timeoutMs: ms,
      headers: { "User-Agent": UA, Accept: "*/*" },
    });
  } catch {
    return { ok: false, status: 0, text: "", headers: null, finalUrl: url, error: "fetch_failed" };
  }
}

function analyzeRobots(robotsText) {
  if (!robotsText) return { hasFile: false, allowed: AI_BOTS, blocked: [] };
  const lines = robotsText.split(/\r?\n/).map((line) => line.trim());
  const groups = {};
  let current = [];
  for (const line of lines) {
    if (/^#/.test(line) || line === "") continue;
    const match = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i);
    if (!match) continue;
    const field = match[1].toLowerCase();
    const val = match[2].trim();
    if (field === "user-agent") {
      const agent = val.toLowerCase();
      if (!groups[agent]) groups[agent] = [];
      current = groups[agent];
    } else if (field === "disallow" && current) {
      current.push(val);
    }
  }
  const blocksRoot = (agent) => {
    const rules = groups[agent.toLowerCase()];
    if (!rules) return false;
    return rules.some((rule) => rule === "/" || rule === "/*");
  };
  const starBlocks = blocksRoot("*");
  const blocked = [];
  const allowed = [];
  for (const bot of AI_BOTS) {
    const explicitlyBlocked = blocksRoot(bot);
    const hasOwnGroup = !!groups[bot.toLowerCase()];
    const isBlocked = explicitlyBlocked || (starBlocks && !hasOwnGroup);
    (isBlocked ? blocked : allowed).push(bot);
  }
  return { hasFile: true, allowed, blocked, starBlocks };
}

function extractSchemaTypes(html) {
  const details = {
    product: false,
    offer: false,
    rating: false,
    review: false,
    org: false,
    breadcrumb: false,
    faq: false,
  };
  if (!html) return details;
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  const collect = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }
    const addType = (value) => {
      if (!value) return;
      const low = String(value).toLowerCase();
      if (low.includes("product")) details.product = true;
      if (low.includes("offer")) details.offer = true;
      if (low.includes("aggregaterating") || low.includes("rating")) details.rating = true;
      if (low.includes("review")) details.review = true;
      if (low.includes("organization") || low.includes("localbusiness") || low.includes("store")) details.org = true;
      if (low.includes("breadcrumb")) details.breadcrumb = true;
      if (low.includes("faqpage") || low.includes("question")) details.faq = true;
    };
    const kind = node["@type"];
    if (Array.isArray(kind)) kind.forEach(addType);
    else addType(kind);
    if (node.offers) details.offer = true;
    if (node.aggregateRating) details.rating = true;
    if (node["@graph"]) collect(node["@graph"]);
    for (const key of Object.keys(node)) {
      if (typeof node[key] === "object") collect(node[key]);
    }
  };
  let match;
  while ((match = re.exec(html))) {
    try {
      collect(JSON.parse(match[1].trim()));
    } catch {
      /* ignore malformed JSON-LD */
    }
  }
  return details;
}

function visibleTextLength(html) {
  if (!html) return 0;
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .length;
}

function detectShopify(home, productsJson) {
  const html = home?.text || "";
  const hdr = home?.headers;
  const signals =
    /cdn\.shopify\.com|myshopify\.com|Shopify\.theme|window\.Shopify|shopify-section|powered by shopify/i.test(html) ||
    (hdr && (hdr.get("x-shopid") || hdr.get("x-shopify-stage") || /shopify/i.test(hdr.get("powered-by") || "")));
  let feedOk = false;
  if (productsJson?.ok && !isHtmlDocument(productsJson.text, productsJson.headers?.get?.("content-type") || "")) {
    try {
      const parsed = JSON.parse(productsJson.text);
      feedOk = Array.isArray(parsed.products);
    } catch {
      /* not json */
    }
  }
  return { isShopify: !!signals || feedOk, feedOk };
}

function metaSignals(html) {
  if (!html) return { title: false, desc: false, og: false };
  return {
    title: /<title[^>]*>[^<]{3,}<\/title>/i.test(html),
    desc: /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{10,}/i.test(html),
    og: /<meta[^>]+property=["']og:(title|description|image)["']/i.test(html),
  };
}

function pillar(key, icon, title, question, score, ok, note) {
  return {
    key,
    i: icon,
    t: title,
    q: question,
    score: Math.max(2, Math.min(98, Math.round(score))),
    ok,
    note,
  };
}

function contentType(response) {
  return response?.headers?.get?.("content-type") || "";
}

function usableRobots(response) {
  if (!response?.ok) return null;
  if (isHtmlDocument(response.text, contentType(response))) return null;
  return response.text || "";
}

function emptyFetch(url) {
  return { ok: false, status: 0, text: "", headers: null, finalUrl: url, error: "budget" };
}

/**
 * @param {string} input
 * @param {{ fetchFn?: Function, budgetMs?: number }} [options]
 */
export async function scanStore(input, { fetchFn = fetchText, budgetMs = CORE_BUDGET_MS } = {}) {
  const page = parsePublicHttpUrl(input);
  if (!page) return { error: "That doesn't look like a valid website URL." };
  const origin = page.origin;
  const clean = page.hostname.replace(/^www\./i, "");
  const started = Date.now();
  const remaining = () => budgetMs - (Date.now() - started);

  const fetchWithin = async (url, ms) => {
    const left = remaining();
    if (left < 800) return emptyFetch(url);
    return fetchFn(url, Math.min(ms, left));
  };

  const [home, robots, llms, sitemap, productsJson, ucp] = await Promise.all([
    fetchFn(page.href, 8000),
    fetchFn(origin + "/robots.txt", 5000),
    fetchFn(origin + "/llms.txt", 5000),
    fetchFn(origin + "/sitemap.xml", 5000),
    fetchFn(origin + "/products.json?limit=1", 5000),
    fetchFn(origin + "/.well-known/ucp", 4000),
  ]);

  if (!home?.ok && !home?.text) {
    return { error: `Couldn't reach ${clean}. Check the URL, or the site may be blocking automated requests.` };
  }

  const html = home.text || "";
  const robotsText = usableRobots(robots);
  const robotsInfo = analyzeRobots(robotsText);
  const hasLlms = isUsableLlms(llms);

  let sitemapHit = isSitemapDocument(sitemap) ? sitemap : null;
  let sitemapWasHtml = !sitemapHit && isHtmlDocument(sitemap?.text, contentType(sitemap));
  if (!sitemapHit && remaining() > 1500) {
    const tried = new Set([origin + "/sitemap.xml"]);
    const extras = [];
    for (const loc of sitemapUrlsFromRobots(robotsText, origin)) {
      if (!tried.has(loc)) extras.push(loc);
    }
    for (const path of ["/sitemap_index.xml", "/wp-sitemap.xml"]) {
      const loc = origin + path;
      if (!tried.has(loc) && !extras.includes(loc)) extras.push(loc);
    }
    const batch = extras.slice(0, 2);
    const followUps = await Promise.all(batch.map((loc) => fetchWithin(loc, 4000)));
    for (const follow of followUps) {
      if (isSitemapDocument(follow)) {
        sitemapHit = follow;
        sitemapWasHtml = false;
        break;
      }
      if (isHtmlDocument(follow?.text, contentType(follow))) sitemapWasHtml = true;
    }
  }
  const hasSitemap = Boolean(sitemapHit);

  const { isShopify, feedOk } = detectShopify(home, productsJson);
  const productUrl = pickProductUrl(origin, {
    html,
    productsJsonText: productsJson?.ok ? productsJson.text : "",
    sitemapText: sitemapHit?.text || "",
  });
  let productPage = null;
  if (productUrl && remaining() > 1500) {
    const fetched = await fetchWithin(productUrl, 6000);
    const finalUrl = fetched?.finalUrl || productUrl;
    let same = false;
    try {
      same = new URL(finalUrl).hostname.replace(/^www\./i, "") === page.hostname.replace(/^www\./i, "");
    } catch {
      same = false;
    }
    if (fetched?.ok && same) productPage = fetched;
  }

  let protocol = commerceProtocolFrom(ucp);
  if (!protocol && remaining() > 1200) {
    protocol = commerceProtocolFrom(await fetchWithin(origin + "/.well-known/acp.json", 4000));
  }

  const homeSchema = extractSchemaTypes(html);
  const productSchema = productPage?.ok ? extractSchemaTypes(productPage.text || "") : null;
  const schema = mergeSchema(homeSchema, productSchema);
  const meta = metaSignals(html);
  const textLen = visibleTextLength(html);
  const jsLocked = textLen < 500 && (html.match(/<script/gi)?.length || 0) > 5;
  const pageText = `${html}\n${productPage?.text || ""}`;

  let foundScore = 30 + (robotsInfo.allowed.length / AI_BOTS.length) * 50;
  if (hasSitemap) foundScore += 12;
  if (home.ok) foundScore += 8;
  const foundOk = foundScore >= 70;
  const foundNote = robotsInfo.blocked.length
    ? `robots.txt blocks ${robotsInfo.blocked.slice(0, 3).join(", ")}${robotsInfo.blocked.length > 3 ? " +more" : ""} — those AI agents can't crawl you.`
    : hasSitemap
      ? "AI agent crawlers are allowed and a sitemap is live — agents can discover you."
      : sitemapWasHtml
        ? "AI crawlers are allowed, but the sitemap response was HTML (a soft 404 or a challenge page), so it was not counted."
        : "AI crawlers are allowed, but no sitemap was found — including Sitemap: links in robots.txt.";

  let undScore = 20;
  if (schema.product) undScore += 30;
  else if (Object.values(schema).some(Boolean)) undScore += 14;
  if (hasLlms) undScore += 22;
  if (meta.title) undScore += 8;
  if (meta.desc) undScore += 8;
  if (meta.og) undScore += 6;
  if (feedOk) undScore += 10;
  if (jsLocked) undScore -= 28;
  const undOk = undScore >= 70;
  const undNote = jsLocked
    ? "Your content loads via JavaScript — agents often see a near-empty page. Server-render key product info."
    : !schema.product && !hasLlms
      ? "No product schema or llms.txt found — agents have to guess what you sell."
      : schema.product && hasLlms
        ? "Product schema and llms.txt present — agents read your catalog cleanly."
        : "Some structured data present — add the missing piece (product schema or llms.txt) for full clarity.";

  let recScore = 28;
  if (schema.rating) recScore += 26;
  if (schema.review) recScore += 16;
  if (schema.org) recScore += 16;
  if (schema.offer) recScore += 10;
  if (schema.breadcrumb) recScore += 6;
  if (meta.desc) recScore += 6;
  const recOk = recScore >= 70;
  const recNote = schema.rating || schema.review
    ? "Review/rating data is machine-readable — agents can cite your social proof when recommending you."
    : "No review or rating schema found — agents skip you for rivals whose ratings they can read.";

  let buyScore = 22;
  if (protocol) buyScore += 26;
  if (feedOk) buyScore += 18;
  if (schema.offer) buyScore += 16;
  if (/add.to.cart|\/cart|checkout/i.test(pageText)) buyScore += 8;
  const buyOk = buyScore >= 70;
  const protocolLabel = protocol?.kind === "acp" ? "ACP" : "UCP";
  const buyNote = protocol
    ? `${protocolLabel} discovery profile verified${protocol.version ? ` (${protocol.version})` : ""}. This is a published agent-checkout profile, not a completed test purchase.`
    : isShopify
      ? "Shopify was detected, but no UCP or ACP discovery profile could be verified, so agent checkout is not assumed."
      : schema.offer
        ? "Offer/price data is present, but no UCP or ACP discovery profile was verified — agents can read a price, not necessarily check out."
        : "No verifiable agent-checkout profile (UCP/ACP) or price feed was detected.";

  const findings = [
    pillar("discover", "🔍", "Found", "Can agents crawl & index you?", foundScore, foundOk, foundNote),
    pillar("understand", "🧩", "Understood", "Do agents understand your products?", undScore, undOk, undNote),
    pillar("recommend", "⭐", "Recommended", "Will an agent pick you over a rival?", recScore, recOk, recNote),
    pillar("transact", "🛒", "Bought", "Can an agent actually check out?", buyScore, buyOk, buyNote),
  ];

  const total = Math.round(findings.reduce((sum, item) => sum + item.score, 0) / findings.length);
  const gap = Math.max(3, Math.min(48, 88 - total));
  const verdict =
    total >= 80
      ? `An AI agent found ${clean}, understood your catalog, and could complete a purchase. You're ahead.`
      : total >= 60
        ? `An AI agent found ${clean} but hesitated — some products were unclear and checkout was uncertain.`
        : foundScore < 55
          ? `An AI agent struggled to even see ${clean} — it's largely invisible to AI shoppers right now.`
          : `An AI agent saw ${clean} but couldn't confidently recommend it, and gave up before buying.`;

  return { clean, total, gap, findings, verdict, isShopify };
}
