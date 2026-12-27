import { safeFetchText } from "./safe-fetch.js";

/**
 * Agent-readiness scanner (Engine 1). Shared by REST /api/scan and MCP scan_store.
 * Response shape for scanStore() is the existing Report contract - do not change it.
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

function normalizeUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!u.hostname.includes(".") || u.username || u.password || !["http:", "https:"].includes(u.protocol)) return null;
    return u;
  } catch {
    return null;
  }
}

async function fetchText(url, ms = 7000) {
  try {
    return await safeFetchText(url, {
      timeoutMs: ms,
      headers: { "User-Agent": UA, Accept: "*/*" },
    });
  } catch (e) {
    return {
      ok: false,
      status: 0,
      text: "",
      headers: null,
      error: String(e),
    };
  }
}

function analyzeRobots(robotsText) {
  if (!robotsText) return { hasFile: false, allowed: [], blocked: [], unknown: AI_BOTS };
  // Only assess access to the root path. Merge repeated groups and
  // apply each directive to every agent named in its group.
  const groups = new Map();
  let agents = new Set();
  let hasRules = false;
  for (const raw of robotsText.split(/\r\n?|\n/)) {
    const line = raw.split("#", 1)[0].trim();
    const m = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (hasRules) agents = new Set();
      hasRules = false;
      if (!/^(?:\*|[a-z0-9_-]+)$/i.test(value)) continue;
      const agent = value.toLowerCase();
      agents.add(agent);
      if (!groups.has(agent)) groups.set(agent, { allow: false, disallow: false });
      continue;
    }
    hasRules = true;
    if (!/^\/\**\$?$/.test(value)) continue;
    for (const agent of agents) groups.get(agent)[field] = true;
  }
  if (!groups.size) return { hasFile: false, allowed: [], blocked: [], unknown: AI_BOTS };
  const blocksRoot = (ua) => {
    const rules = groups.get(ua.toLowerCase());
    return Boolean(rules?.disallow && !rules.allow);
  };
  const starBlocks = blocksRoot("*");
  const blocked = [];
  const allowed = [];
  for (const bot of AI_BOTS) {
    const explicitlyBlocked = blocksRoot(bot);
    const hasOwnGroup = groups.has(bot.toLowerCase());
    const isBlocked = explicitlyBlocked || (starBlocks && !hasOwnGroup);
    (isBlocked ? blocked : allowed).push(bot);
  }
  return { hasFile: true, allowed, blocked, starBlocks };
}

function extractSchemaTypes(html) {
  const types = new Set();
  const details = { product: false, offer: false, rating: false, review: false, org: false, breadcrumb: false, faq: false };
  if (!html) return { types, details };
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  const collect = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(collect);
    const t = node["@type"];
    const addT = (x) => {
      if (!x) return;
      const s = String(x);
      types.add(s);
      const low = s.toLowerCase();
      if (low.includes("product")) details.product = true;
      if (low.includes("offer")) details.offer = true;
      if (low.includes("aggregaterating") || low.includes("rating")) details.rating = true;
      if (low.includes("review")) details.review = true;
      if (low.includes("organization") || low.includes("localbusiness") || low.includes("store")) details.org = true;
      if (low.includes("breadcrumb")) details.breadcrumb = true;
      if (low.includes("faqpage") || low.includes("question")) details.faq = true;
    };
    if (Array.isArray(t)) t.forEach(addT);
    else addT(t);
    if (node.offers) details.offer = true;
    if (node.aggregateRating) details.rating = true;
    // The traversal below already includes @graph.
    for (const k in node) if (typeof node[k] === "object") collect(node[k]);
  };
  while ((m = re.exec(html))) {
    try {
      collect(JSON.parse(m[1].trim()));
    } catch {
      /* ignore malformed */
    }
  }
  return { types, details };
}

function detectSiteType(html, structured) {
  // Classify only from independent public evidence; ecommerce terms alone are not SaaS.
  const meta = (html.match(/<title[^>]*>[\s\S]*?<\/title>|<meta[^>]+(?:name=["']description["']|property=["']og:description["'])[^>]*>/gi) || []).join(" ");
  const visible = (html || "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 20000);
  const content = meta + " " + visible;
  const explicit = /\b(?:saas|software as a service|subscription software|cloud-based software)\b/i.test(meta);
  const softwareService = /\b(?:platform|software|automation tool|app|dashboard)\b/i.test(content);
  const merchantIntegration = /\b(?:shopify|woocommerce)\b/i.test(content) && /\b(?:integrat(?:e|ion|ions)|plugin|connect (?:your|a) store|store id|api key)\b/i.test(content);
  const paidService = /\b(?:pricing|plans|per month|\/month|\/mo|free trial|start free trial|subscribe)\b/i.test(content);
  const cartRecoveryService = /\b(?:abandoned carts?|cart recovery|recover(?:y|ies)? (?:abandoned )?carts?)\b/i.test(content) && /\b(?:whatsapp|automated messages|recovery messages)\b/i.test(content);
  const strongServiceEvidence = softwareService && paidService && (merchantIntegration || cartRecoveryService);
  const type = structured || explicit || strongServiceEvidence ? "saas" : "unknown";
  return { classification: type, basis: structured ? "Software application structured data" : explicit ? "Explicit SaaS metadata" : strongServiceEvidence ? "Service platform, subscription/trial and merchant integration or recovery workflow signals" : "Insufficient evidence to classify this website" };
}

function saasConversionSignals(html, softwareSchema) {
  // Presence-only signals on sampled homepage; never assert a functional signup/payment.
  const markup = (html || "").replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const label = value => value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const visible = label(markup);
  const links = [...markup.matchAll(/<a\b[^>]*?\shref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map(m => ({ href: m[1].trim(), label: label(m[2]) }))
    .filter(({ href }) => href && href !== "#" && !/^(?!https?:)[a-z][\w+.-]*:/i.test(href));
  const signupButton = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)]
    .some(([, attrs, body]) => !/\s(?:disabled|hidden)\b|\saria-disabled=["']true["']/i.test(attrs)
      && /^(?:sign[ -]?up|register|create (?:an? |your )?account)(?: now| for free| free)?$/i.test(label(body)));
  const pricingMention = /\b(?:pricing|subscription plans?|monthly plans?|per month|\/month|\/mo)\b/i.test(visible);
  const trialMention = /\b(?:free trial|start (?:a |your )?trial|try (?:it )?free)\b/i.test(visible);
  const signupLink = links.some(l => /\b(?:sign[ -]?up|register|create (?:an? |your )?account)\b/i.test(l.label) || /\/(?:sign-up|signup|register)(?:[/?#]|$)/i.test(l.href));
  const pricingLink = links.some(l => /\b(?:pricing|plans)\b/i.test(l.label) || /\/pricing(?:[/?#]|$)/i.test(l.href));
  return { pricingMention, pricingLink, trialMention, signupLink, signupButton, softwareSchema, scope: "Homepage markup only; no navigation, registration, billing or conversion executed." };
}

function visibleTextLength(html) {
  if (!html) return 0;
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length;
}

function detectShopify(home, productsJson) {
  const h = home?.text || "";
  const hdr = home?.headers;
  const signals =
    /cdn\.shopify\.com|myshopify\.com|Shopify\.theme|window\.Shopify|shopify-section|powered by shopify/i.test(h) ||
    (hdr && (hdr.get("x-shopid") || hdr.get("x-shopify-stage") || /shopify/i.test(hdr.get("powered-by") || "")));
  let feedOk = false;
  let handle = null;
  if (productsJson?.ok) {
    try {
      const j = JSON.parse(productsJson.text);
      feedOk = Array.isArray(j.products) &&
        j.products.length > 0 &&
        j.products.every((product) =>
          product !== null &&
          typeof product === "object" &&
          !Array.isArray(product) &&
          Number.isInteger(product.id) &&
          product.id > 0 &&
          typeof product.title === "string" &&
          product.title.trim().length > 0
        );
      if (feedOk) handle = j.products.find(p => typeof p.handle === "string" && /^[a-z0-9][a-z0-9-]{0,200}$/i.test(p.handle))?.handle;
    } catch {
      /* not json */
    }
  }
  return { isShopify: !!signals || feedOk, feedOk, handle };
}

const PRODUCT_PATH = /^\/(?:collections\/[^/]+\/)?products?\/[^/]+\/?$/i;

function sampleProductUrls(html, baseUrl, handle, sitemapText, max = 2) {
  const urls = new Set();
  const base = new URL(baseUrl);
  function add(raw) {
    try {
      const url = new URL(raw.replace(/&amp;/g, "&"), base);
      if (url.origin !== base.origin || url.username || url.password || !PRODUCT_PATH.test(url.pathname)) return;
      urls.add(url.origin + url.pathname);
    } catch { /* ignore malformed links */ }
  }
  if (handle) add("/products/" + handle);
  for (const match of sitemapText.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    if (urls.size >= max) break;
    add(match[1]);
  }
  for (const match of html.matchAll(/<a\b[^>]*\shref\s*=\s*["']([^"']+)["']/gi)) {
    if (urls.size >= max) break;
    add(match[1]);
  }
  return [...urls];
}

function metaSignals(html) {
  if (!html) return { title: false, desc: false, og: false };
  return {
    title: /<title[^>]*>[^<]{3,}<\/title>/i.test(html),
    desc: /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{10,}/i.test(html),
    og: /<meta[^>]+property=["']og:(title|description|image)["']/i.test(html),
  };
}

function pillar(key, i, t, q, score, ok, note) {
  return { key, i, t, q, score: Math.max(2, Math.min(98, Math.round(score))), ok, note };
}

function canonicalHostname(hostname) {
  return String(hostname || "").replace(/^www\./i, "").toLowerCase();
}

function standardWebPort(url) {
  if (!url.port) return true;
  return (url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443");
}

/**
 * HTTP may stay on HTTP or upgrade to HTTPS.
 * HTTPS must stay on HTTPS. A downgrade to HTTP is rejected.
 * The final host may differ only by a www prefix, the path must be
 * exactly /robots.txt, and the URL must have no query and a standard port.
 */
function robotsFinalAllowed(requestedHref, finalHref) {
  if (!finalHref) return true;
  let requested;
  let finalUrl;
  try {
    requested = new URL(requestedHref);
    finalUrl = new URL(finalHref);
  } catch {
    return false;
  }
  const protocolOk =
    (requested.protocol === "http:" && (finalUrl.protocol === "http:" || finalUrl.protocol === "https:")) ||
    (requested.protocol === "https:" && finalUrl.protocol === "https:");
  return protocolOk &&
    canonicalHostname(finalUrl.hostname) === canonicalHostname(requested.hostname) &&
    finalUrl.pathname === "/robots.txt" &&
    finalUrl.search === "" &&
    standardWebPort(finalUrl);
}

/**
 * Full Engine-1 scan. REST `/api/scan` depends on this exact return shape.
 * @param {string} input
 */
export async function scanStore(input, { fetchFn = fetchText } = {}) {
  const u = normalizeUrl(input);
  if (!u) return { error: "That doesn't look like a valid website URL." };
  if (u.port && !["80", "443"].includes(u.port)) return { error: "Only standard web ports are supported." };
  const origin = u.origin;
  const clean = u.hostname.replace(/^www\./, "");

  const [home, robots, llms, sitemap, productsJson] = await Promise.all([
    fetchFn(u.href, 8000),
    fetchFn(origin + "/robots.txt", 5000),
    fetchFn(origin + "/llms.txt", 5000),
    fetchFn(origin + "/sitemap.xml", 5000),
    fetchFn(origin + "/products.json?limit=1", 5000),
  ]);

  if (!home.ok || !home.text?.trim()) {
    return { error: `Couldn't reach ${clean}. Check the URL, or the site may be blocking automated requests.` };
  }

  const html = home.text || "";
  const { types, details: homeSchemaEarly } = extractSchemaTypes(html);
  const softwareSchema = [...types].some(type => /^(?:https?:\/\/schema\.org\/)?(?:SoftwareApplication|WebApplication)$/i.test(type));
  const siteTypeEvidence = detectSiteType(html, softwareSchema);
  let siteType = siteTypeEvidence.classification;
  const robotsUrl = origin + "/robots.txt";
  const robotsContentType = robots.headers?.get?.("content-type") ?? null;
  const robotsFinalUrl = robots.finalUrl || null;
  const robotsPathValid = robotsFinalAllowed(robotsUrl, robotsFinalUrl);
  const robotsIsHtml = /(?:text\/html|application\/xhtml\+xml)/i.test(robotsContentType || "") ||
    /<!doctype\s+html|<html(?:\s|>)/i.test(robots.text || "");
  const robotsInfo = analyzeRobots(robots.ok && robotsPathValid && !robotsIsHtml ? robots.text : null);
  const robotsVerified = robots.ok && robotsInfo.hasFile;
  const evidence = {
    scannedUrl: u.href,
    checkedAt: new Date().toISOString(),
    checks: {
      homepage: { url: u.href, status: home.status, reachable: home.ok },
      robots: {
        url: robotsUrl,
        status: robots.status,
        available: robotsVerified,
        finalUrl: robotsFinalUrl,
        contentType: robotsContentType,
        blockedBots: robotsInfo.blocked,
        verificationReason: !robots.ok
          ? "http_error"
          : !robotsPathValid
            ? "unexpected_redirect"
            : robotsIsHtml
              ? "html_response"
              : !robotsInfo.hasFile
                ? "robots_directives_not_verified"
                : "verified",
      },
      sitemap: { url: origin + "/sitemap.xml", status: sitemap.status, available: sitemap.ok },
      llms: { url: origin + "/llms.txt", status: llms.status, available: llms.ok },
      productFeed: { url: origin + "/products.json?limit=1", status: productsJson.status, available: productsJson.ok },
    },
  };
  // Detect sitemap signals only, without treating commented examples as entries.
  const xml = (sitemap.text || "").replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, value) => value.includes("<") ? "" : value).trim();
  const root = xml.match(/^(?:<\?xml[^>]*>\s*)?<(urlset|sitemapindex)(?=[\s>])[^>]*>([\s\S]*)<\/\1\s*>$/);
  const index = root?.[1] === "sitemapindex";
  const startEntry = index ? /<sitemap(?:\s[^>]*)?>/ : /<url(?:\s[^>]*)?>/;
  const endEntry = index ? /<\/sitemap\s*>/ : /<\/url\s*>/;
  const hasSitemap = sitemap.ok && Boolean(root) && !/<(?:html|body|script)\b/i.test(xml) &&
    root[2].split(endEntry).slice(0, -1).some(part => {
      const start = part.match(startEntry);
      if (!start) return false;
      const loc = part.slice(start.index + start[0].length).match(/<loc>\s*([^<]+?)\s*<\/loc>/);
      return Boolean(loc && /^https?:\/\/[^/\s][^\s]*$/i.test(loc[1]) && URL.canParse(loc[1]));
    });
  const { isShopify, feedOk, handle } = detectShopify(home, productsJson);
  const productUrls = sampleProductUrls(html, u.href, handle, hasSitemap ? sitemap.text : "");
  const productPages = await Promise.all(productUrls.map(async (url) => {
    try {
      const response = await fetchFn(url, 5000);
      const finalUrl = response.finalUrl || url;
      let sameOrigin = false;
      try {
        sameOrigin = new URL(finalUrl).origin === origin;
      } catch {
        sameOrigin = false;
      }
      const productPath = sameOrigin && PRODUCT_PATH.test(new URL(finalUrl).pathname);
      const distinctPage = response.text?.trim() && response.text.trim() !== html.trim();
      const valid = Boolean(response.ok && productPath && distinctPage && !response.error);
      return {
        url,
        finalUrl,
        status: response.status,
        reachable: valid,
        verificationReason: response.error
          ? "fetch_error"
          : !response.ok
            ? "http_error"
            : !sameOrigin
              ? "off_origin_redirect"
              : !productPath || !distinctPage
                ? "product_page_unverified"
                : "verified",
        schema: valid ? extractSchemaTypes(response.text).details : null,
      };
    } catch {
      return {
        url,
        finalUrl: null,
        status: 0,
        reachable: false,
        verificationReason: "fetch_error",
        schema: null,
      };
    }
  }));
  evidence.checks.productPages = productPages;
  evidence.checks.productFeed.validJsonFeed = feedOk;

  const commerceEvidence =
    isShopify ||
    feedOk ||
    homeSchemaEarly.product ||
    productPages.some((page) => page.reachable && page.schema?.product) ||
    productPages.some((page) => page.reachable && /\/(?:products?|shop)\//i.test(page.url));
  if (feedOk || (siteType !== "saas" && commerceEvidence)) {
    siteType = "ecommerce";
    siteTypeEvidence.classification = "ecommerce";
    siteTypeEvidence.basis = "Observed commerce platform, product schema, feed or reachable product-page evidence";
  }
  evidence.checks.siteType = siteTypeEvidence;
  if (siteType === "saas") evidence.checks.saasConversion = saasConversionSignals(html, softwareSchema);
  const verifiedProductPages = productPages.filter((page) => page.reachable);
  const canAssertMissingProductSchema = verifiedProductPages.length > 0;
  const schema = { ...homeSchemaEarly };
  for (const page of productPages) {
    if (page.schema) for (const key of Object.keys(schema)) schema[key] ||= page.schema[key];
  }
  // Some stores return the storefront HTML with a 200 for every missing file.
  const llmsType = llms.headers?.get?.("content-type") || "";
  const hasLlms = llms.ok && !/text\/html|application\/xhtml\+xml/i.test(llmsType) &&
    !/<!doctype\s+html|<(?:html|head|body|script|title)\b/i.test(llms.text) &&
    /agent|allow|company|product|http/i.test(llms.text) && llms.text.trim().length > 20;
  evidence.checks.sitemap.validXmlSignals = hasSitemap;
  evidence.checks.sitemap.reason = !sitemap.ok
    ? "Sitemap endpoint did not return a successful HTTP response."
    : hasSitemap
      ? "Recognizable sitemap XML elements were detected."
      : "Endpoint responded successfully but recognizable sitemap XML elements were not detected.";
  const meta = metaSignals(html);
  const textLen = visibleTextLength(html);
  const jsLocked = textLen < 500 && (html.match(/<script/gi)?.length || 0) > 5;

  let foundScore = 40;
  const totalBots = AI_BOTS.length;
  const allowedRatio = robotsInfo.hasFile ? robotsInfo.allowed.length / totalBots : 0;
  foundScore = 30 + allowedRatio * 50;
  if (hasSitemap) foundScore += 12;
  if (home.ok) foundScore += 8;
  const foundOk = foundScore >= 70;
  const foundNote = !robotsVerified
    ? "robots.txt could not be verified; crawler permissions are unknown."
    : robotsInfo.blocked.length
    ? `robots.txt blocks ${robotsInfo.blocked.slice(0, 3).join(", ")}${robotsInfo.blocked.length > 3 ? " +more" : ""} at the root path. Other paths may have different rules.`
    : hasSitemap
      ? "robots.txt root rules and sitemap were detected; actual AI indexing was not tested."
      : "Sitemap XML could not be verified even if its endpoint responded; inspect the response content.";

  let undScore = 20;
  if (siteType === "saas") {
    if (schema.org) undScore += 16;
    if (evidence.checks.saasConversion.softwareSchema) undScore += 8;
  } else if (schema.product) undScore += 30;
  else if (Object.values(schema).some(Boolean)) undScore += 14;
  if (hasLlms) undScore += 22;
  if (meta.title) undScore += 8;
  if (meta.desc) undScore += 8;
  if (meta.og) undScore += 6;
  if (feedOk) undScore += 10;
  if (jsLocked) undScore -= 28;
  const undOk = undScore >= 70;
  const undNote = siteType === "saas" && !jsLocked
    ? "SaaS site: assess service descriptions and organization identity; product catalog schema is not required."
    : jsLocked
    ? "Your content loads via JavaScript — agents often see a near-empty page. Server-render key product info."
    : siteType === "unknown"
      ? "General structured data and content signals were sampled; website type is unverified."
      : !canAssertMissingProductSchema && !schema.product
        ? "Product-page schema could not be verified; no missing Product markup claim is made."
        : !schema.product && !hasLlms
          ? "Product schema was not detected in the sampled pages; catalog-wide coverage is unknown."
          : schema.product && hasLlms
            ? "Product schema and llms.txt were detected in sampled pages; catalog-wide coverage is unverified."
            : "Some structured data present — add the missing piece (product schema or llms.txt) for full clarity.";

  let recScore = 28;
  if (schema.rating) recScore += 26;
  if (schema.review) recScore += 16;
  if (schema.org) recScore += 16;
  if (schema.offer) recScore += 10;
  if (schema.breadcrumb) recScore += 6;
  if (meta.desc) recScore += 6;
  const recOk = recScore >= 70;
  const recNote = siteType === "saas"
    ? "SaaS recommendation signals are preliminary; no actual AI recommendation was tested."
    : siteType === "unknown"
      ? "General recommendation signals were sampled; website type and actual AI recommendations were not verified."
      : !canAssertMissingProductSchema && !schema.rating && !schema.review
        ? "Product-page review/rating markup could not be verified; no AI recommendation behavior was tested."
        : schema.rating || schema.review
          ? "Review/rating markup detected in sampled pages; accuracy and AI use were not verified."
          : "Review/rating markup was not detected in sampled pages; no recommendation behavior was tested.";

  let buyScore = 22;
  if (siteType === "saas") {
    // Discovery-only evidence, capped below "ready"; signup and billing are not exercised.
    const signals = evidence.checks.saasConversion;
    buyScore = 22 + (signals.pricingMention ? 7 : 0)
      + (signals.pricingLink ? 5 : 0)
      + (signals.trialMention ? 6 : 0)
      + (signals.signupLink ? 8 : 0)
      + (signals.softwareSchema ? 5 : 0);
    buyScore = Math.min(55, buyScore);
  } else if (siteType === "ecommerce") {
    if (isShopify) buyScore += 8; // platform detection alone does not prove agent checkout
    if (feedOk) buyScore += 18;
    if (schema.offer) buyScore += 16;
    if (/add.to.cart|\/cart|checkout/i.test(html)) buyScore += 10;
  }
  const buyOk = buyScore >= 70;
  const conversion = evidence.checks.saasConversion;
  const buyNote = siteType === "saas"
    ? `Homepage: ${conversion.pricingLink ? "pricing link found" : "pricing link not detected"}; ${conversion.signupLink ? "signup link found" : conversion.signupButton ? "signup button found, no direct signup link detected" : "signup link or button not detected"}. SaaS signup, trial, billing and agent conversion were not tested.`
    : siteType === "unknown"
      ? "Website type is unverified; no purchase or conversion flow was tested."
      : !canAssertMissingProductSchema && !schema.offer
        ? "Product-page price/offer markup could not be verified; agent checkout was not tested."
        : schema.offer
          ? "Price/offer markup detected. Agent checkout was not tested; verify purchase flow separately."
          : "Price/offer markup not detected in sampled pages. Agent checkout was not tested.";

  const findings = [
    pillar("discover", "🔍", "Found", "Are basic crawler/discovery signals present?", foundScore, foundOk, foundNote),
    pillar("understand", "🧩", "Understood", siteType === "saas" ? "Are service and software details understandable?" : siteType === "unknown" ? "Are basic website information signals present?" : "Are product information signals present?", undScore, undOk, undNote),
    pillar("recommend", "⭐", "Recommended", "Are recommendation-supporting signals present?", recScore, recOk, recNote),
    pillar("transact", "🛒", "Bought", siteType === "saas" ? "Are SaaS signup and pricing paths discoverable?" : siteType === "unknown" ? "Is a conversion path verifiable?" : "Can an agent actually check out?", buyScore, buyOk, buyNote),
  ];

  const total = Math.round(findings.reduce((a, b) => a + b.score, 0) / findings.length);
  const issues = [
    !robotsVerified && { id: "robots_unverified", pillar: "Found", severity: "medium", problem: "robots.txt could not be verified", evidence: evidence.checks.robots, fix: "Check robots.txt response and confirm crawler rules manually." },
    robotsInfo.blocked.length > 0 && { id: "bots_blocked", pillar: "Found", severity: "high", problem: "AI crawler access restricted", evidence: evidence.checks.robots, fix: "Review robots.txt and allow only the crawlers you intend to support." },
    !hasSitemap && { id: "sitemap_missing", pillar: "Found", severity: "medium", problem: "Valid sitemap XML not verified", evidence: evidence.checks.sitemap, fix: "Check whether sitemap.xml returns actual sitemap XML (not an HTML fallback), then reference a valid sitemap in robots.txt." },
    siteType === "unknown" && { id: "site_type_unverified", pillar: "Understood", severity: "low", problem: "Website type unclear from the sampled pages", evidence: { ...evidence.checks.homepage, classification: siteType }, fix: "Check that your homepage title and description explain what you offer. Use structured data that matches the visible content." },
    siteType === "saas" && !softwareSchema && { id: "software_schema_unverified", pillar: "Understood", severity: "low", problem: "Software application JSON-LD not detected on the homepage", evidence: { ...evidence.checks.homepage, softwareSchema: false }, fix: "If this page describes your app, add WebApplication or SoftwareApplication JSON-LD with its name, URL and description." },
    siteType === "saas" && !conversion.pricingLink && {
      id: "saas_pricing_link_unverified", pillar: "Bought", severity: "low",
      problem: "Pricing link not detected on the homepage",
      evidence: { ...evidence.checks.homepage, pricingLink: false, pricingMention: conversion.pricingMention },
      fix: "If plans are public, link to the pricing page or plans section with a clearly labeled Pricing link.",
    },
    siteType === "saas" && !conversion.signupLink && {
      id: "saas_signup_link_unverified", pillar: "Bought", severity: "low",
      problem: conversion.signupButton ? "Signup button found without a detectable direct signup link" : "Signup link not detected on the homepage",
      evidence: { ...evidence.checks.homepage, signupLink: false, signupButton: conversion.signupButton },
      fix: conversion.signupButton
        ? "Keep the signup button. If signup opens a dialog, offer a direct link to a registration page as a fallback and test it while signed out."
        : "If self-service registration is available, add a Sign up link to the registration page and test it while signed out.",
    },
    siteType === "ecommerce" && canAssertMissingProductSchema && !schema.product && { id: "product_schema_missing", pillar: "Understood", severity: "high", problem: "Product schema not detected in sampled pages", evidence: { scannedUrls: [u.href, ...productUrls], productSchemaDetected: false }, fix: "Add accurate Product/Offer JSON-LD on actual product pages; this limited sample does not measure catalog coverage." },
    siteType === "ecommerce" && canAssertMissingProductSchema && !schema.offer && { id: "offer_schema_missing", pillar: "Bought", severity: "medium", problem: "Offer markup not detected in sampled pages", evidence: { scannedUrls: [u.href, ...productUrls], offerDetected: false }, fix: "Verify price and availability on product pages with accurate Offer markup." },
    siteType === "ecommerce" && canAssertMissingProductSchema && !schema.rating && { id: "rating_schema_missing", pillar: "Recommended", severity: "low", problem: "Rating markup not detected in sampled pages", evidence: { scannedUrls: [u.href, ...productUrls], ratingDetected: false }, fix: "Only publish review/rating structured data when genuine eligible reviews exist." },
  ].filter(Boolean);
  const verdict = total >= 80
    ? `Technical readiness signals for ${clean} look strong in this limited scan. No AI purchase or recommendation was tested.`
    : total >= 60
      ? `Some technical readiness signals for ${clean} need attention. This scan does not test real AI recommendations or checkout.`
      : `Several technical readiness signals for ${clean} need review. This is not a live AI-agent purchase test.`;
  return { clean, total, findings, verdict, isShopify, evidence, issues, scanScope: "Homepage, up to 2 linked product pages, and selected public endpoints; no catalog-wide crawl or live AI-agent checkout test." };
}
