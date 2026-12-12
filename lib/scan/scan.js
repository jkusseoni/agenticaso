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

export const ROBOTS_LIMITS = {
  maxInputChars: 65_536,
  maxLines: 2_000,
  maxGroups: 80,
  maxRulesPerGroup: 80,
  maxPatternChars: 256,
  maxPathChars: 2_048,
  maxStarsPerPattern: 8,
  maxMatchOpsPerPattern: 8_192,
  maxTotalMatchOps: 50_000,
};
/** Per-assessment caps only. They are not a process-wide concurrency limit. */

function stripRobotsInlineComment(value) {
  const cut = String(value).search(/\s+#/);
  return (cut >= 0 ? String(value).slice(0, cut) : String(value)).trim();
}

function isHexChar(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isUnreservedAsciiByte(byte) {
  return (
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) ||
    byte === 0x2d ||
    byte === 0x2e ||
    byte === 0x5f ||
    byte === 0x7e
  );
}

function countSyntaxStars(normalized) {
  let n = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === "*") n += 1;
  }
  return n;
}

/**
 * One-pass RFC 9309-oriented octet normalization.
 * Decodes only percent-encoded ASCII unreserved bytes (ALPHA / DIGIT / "-" / "." / "_" / "~").
 * Reserved and non-ASCII percent-octets stay `%` + uppercase hex and never become matcher syntax.
 * Literal non-ASCII is UTF-8 percent-encoded. Malformed `%` sequences fail closed.
 * Never recursively decodes (`%252A` stays `%252A`).
 */
export function normalizeRobotsOctets(input) {
  const s = String(input);
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === "%") {
      if (i + 2 >= s.length || !isHexChar(s[i + 1]) || !isHexChar(s[i + 2])) {
        return { ok: false, value: null };
      }
      const hex = s[i + 1] + s[i + 2];
      const byte = Number.parseInt(hex, 16);
      if (isUnreservedAsciiByte(byte)) out += String.fromCharCode(byte);
      else out += `%${hex.toUpperCase()}`;
      i += 3;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdfff) return { ok: false, value: null };
    if (code > 127) {
      out += encodeURIComponent(ch);
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { ok: true, value: out };
}

/**
 * Count normalized octets: `%XX` is one octet, each other character is one.
 * Trailing raw `$` is an anchor, not a path octet.
 */
export function normalizedOctetLength(normalized) {
  const raw = String(normalized);
  const s = raw.endsWith("$") ? raw.slice(0, -1) : raw;
  let n = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === "%" && i + 2 < s.length) {
      n += 1;
      i += 3;
    } else {
      n += 1;
      i += 1;
    }
  }
  return n;
}

/**
 * Bounded wildcard match on already-normalized strings.
 * Only a raw `*` is a wildcard and only a raw trailing `$` is an end-anchor.
 * Encoded `%2A` / `%24` are literal octets, not syntax.
 * Non-anchored patterns match a completed prefix of the target; leftover target
 * characters do not fail the match. Anchored `$` requires a complete target match.
 * Greedy last-star retry, aborted when `budget` comparisons are used.
 * Worst case is O(patternLen * pathLen), capped by maxMatchOpsPerPattern.
 */
export function matchRobotsWildcard(pattern, target, budget = ROBOTS_LIMITS.maxMatchOpsPerPattern) {
  const patRaw = String(pattern);
  const str = String(target);
  const anchored = patRaw.endsWith("$");
  const pat = anchored ? patRaw.slice(0, -1) : patRaw;
  let pi = 0;
  let si = 0;
  let star = -1;
  let starMatch = 0;
  let ops = 0;
  const n = pat.length;
  const m = str.length;
  while (si < m) {
    ops += 1;
    if (ops > budget) return { matched: false, exhausted: true, ops };
    if (pi < n && pat[pi] === str[si]) {
      pi += 1;
      si += 1;
    } else if (pi < n && pat[pi] === "*") {
      star = pi;
      starMatch = si;
      pi += 1;
    } else if (star !== -1) {
      pi = star + 1;
      starMatch += 1;
      si = starMatch;
    } else if (!anchored && pi === n) {
      return { matched: true, exhausted: false, ops };
    } else {
      return { matched: false, exhausted: false, ops };
    }
  }
  while (pi < n && pat[pi] === "*") {
    ops += 1;
    if (ops > budget) return { matched: false, exhausted: true, ops };
    pi += 1;
  }
  return { matched: pi === n, exhausted: false, ops };
}

function parseRobotsGroups(robotsText, limits = ROBOTS_LIMITS) {
  const groups = [];
  let current = null;
  let lastWasUserAgent = false;
  let truncated = false;
  let skippedMalformed = 0;
  const raw = String(robotsText || "");
  if (raw.length > limits.maxInputChars) truncated = true;
  const source = truncated ? raw.slice(0, limits.maxInputChars) : raw;
  const lines = source.split(/\r?\n/);
  if (lines.length > limits.maxLines) truncated = true;
  const slice = lines.slice(0, limits.maxLines);
  for (const rawLine of slice) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i);
    if (!match) continue;
    const field = match[1].toLowerCase();
    const val = stripRobotsInlineComment(match[2]);
    if (field === "user-agent") {
      const agent = val.toLowerCase();
      if (!agent) continue;
      if (!lastWasUserAgent || !current) {
        if (groups.length >= limits.maxGroups) {
          truncated = true;
          break;
        }
        current = { agents: new Set(), rules: [] };
        groups.push(current);
      }
      current.agents.add(agent);
      lastWasUserAgent = true;
    } else if (current) {
      lastWasUserAgent = false;
      if (val === "") {
        current.rules.push({ type: field, pattern: "", empty: true, malformed: false });
        continue;
      }
      if (current.rules.length >= limits.maxRulesPerGroup) {
        truncated = true;
        continue;
      }
      let malformed = val.length > limits.maxPatternChars;
      let normalized = "";
      if (!malformed) {
        const norm = normalizeRobotsOctets(val);
        if (!norm.ok || norm.value.length > limits.maxPatternChars) malformed = true;
        else {
          normalized = norm.value;
          if (countSyntaxStars(normalized) > limits.maxStarsPerPattern) malformed = true;
          if (normalized.includes("?")) malformed = true;
        }
      }
      if (malformed) skippedMalformed += 1;
      current.rules.push({ type: field, pattern: val, normalized, empty: false, malformed });
    }
  }
  return { groups, truncated, skippedMalformed };
}

function pathAccessFromRules(rules, pathnameNorm, work) {
  let bestLen = -1;
  let allowed = true;
  let matched = false;
  let malformed = false;
  let restrictiveRules = false;

  for (const rule of rules || []) {
    if (rule.empty) continue;
    if (rule.malformed) {
      malformed = true;
      continue;
    }
    if (rule.type === "disallow" && rule.pattern) restrictiveRules = true;
    const pat = rule.normalized;
    if (!pat || pat.length > ROBOTS_LIMITS.maxPatternChars || pathnameNorm.length > ROBOTS_LIMITS.maxPathChars) {
      malformed = true;
      continue;
    }
    const remaining = work.totalBudget - work.ops;
    if (remaining <= 0) return { allowed: false, matched: false, restrictiveRules, malformed: true, exhausted: true };
    const budget = Math.min(ROBOTS_LIMITS.maxMatchOpsPerPattern, remaining);
    const result = matchRobotsWildcard(pat, pathnameNorm, budget);
    work.ops += result.ops;
    if (result.exhausted) return { allowed: false, matched: false, restrictiveRules, malformed: true, exhausted: true };
    if (!result.matched) continue;
    const len = normalizedOctetLength(pat);
    if (len > bestLen || (len === bestLen && rule.type === "allow")) {
      bestLen = len;
      allowed = rule.type === "allow";
      matched = true;
    }
  }
  return { allowed, matched, restrictiveRules, malformed, exhausted: false };
}

function matchingSpecificity(group, token) {
  let bestLen = -1;
  for (const agent of group.agents) {
    if (agent === "*") continue;
    if (token === agent || token.startsWith(agent)) {
      if (agent.length > bestLen) bestLen = agent.length;
    }
  }
  return bestLen;
}

function selectRobotsGroups(groups, bot) {
  const token = String(bot || "").toLowerCase();
  let bestLen = -1;
  for (const group of groups) {
    const len = matchingSpecificity(group, token);
    if (len > bestLen) bestLen = len;
  }
  if (bestLen >= 0) return groups.filter((group) => matchingSpecificity(group, token) === bestLen);
  const wild = groups.filter((group) => group.agents.has("*"));
  return wild;
}

/**
 * RFC 9309-oriented evaluation of whether listed crawlers may fetch `path`.
 * Incomplete or malformed evaluation is unknown — never credited as fully allowed.
 * Path-specific Disallow/Allow is not treated as a site-wide allow or block.
 * Comparison uses the URL path component only (first raw `?` splits query off).
 * Query-bearing rules are unsupported and classified unknown.
 */
export function analyzeRobots(robotsText, { path = "/", bots = AI_BOTS } = {}) {
  const rawPath = path.startsWith("/") ? path : `/${path}`;
  const qIndex = rawPath.indexOf("?");
  const pathnameRaw = qIndex >= 0 ? rawPath.slice(0, qIndex) : rawPath;
  const pathname = pathnameRaw.length > ROBOTS_LIMITS.maxPathChars
    ? pathnameRaw.slice(0, ROBOTS_LIMITS.maxPathChars)
    : pathnameRaw;
  const pathNorm = normalizeRobotsOctets(pathname);
  const empty = {
    hasFile: false,
    allowed: [...bots],
    blocked: [],
    partial: [],
    unknown: [],
    incomplete: false,
    assessedPath: pathname,
    workOps: 0,
  };
  if (!pathNorm.ok || pathNorm.value.length > ROBOTS_LIMITS.maxPathChars) {
    return {
      hasFile: Boolean(robotsText),
      allowed: [],
      blocked: [],
      partial: [],
      unknown: [...bots],
      incomplete: true,
      assessedPath: pathname,
      workOps: 0,
    };
  }
  if (!robotsText) return empty;

  const parsed = parseRobotsGroups(robotsText);
  if (parsed.truncated) {
    return {
      hasFile: true,
      allowed: [],
      blocked: [],
      partial: [],
      unknown: [...bots],
      incomplete: true,
      assessedPath: pathname,
      workOps: 0,
    };
  }
  const work = { ops: 0, totalBudget: ROBOTS_LIMITS.maxTotalMatchOps };
  const allowed = [];
  const blocked = [];
  const partial = [];
  const unknown = [];
  let incomplete = false;

  for (const bot of bots) {
    if (incomplete || work.ops >= ROBOTS_LIMITS.maxTotalMatchOps) {
      unknown.push(bot);
      incomplete = true;
      continue;
    }
    const selected = selectRobotsGroups(parsed.groups, bot);
    if (!selected.length) {
      allowed.push(bot);
      continue;
    }
    const merged = selected.flatMap((group) => group.rules);
    const access = pathAccessFromRules(merged, pathNorm.value, work);
    if (access.exhausted) {
      incomplete = true;
      unknown.push(bot);
      continue;
    }
    if (access.malformed) {
      unknown.push(bot);
      continue;
    }
    if (!access.allowed) blocked.push(bot);
    else if (access.restrictiveRules) {
      allowed.push(bot);
      partial.push(bot);
    } else allowed.push(bot);
  }

  return {
    hasFile: true,
    allowed,
    blocked,
    partial,
    unknown,
    incomplete,
    assessedPath: pathname,
    workOps: work.ops,
  };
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
  const robotsInfo = analyzeRobots(robotsText, { path: page.pathname || "/" });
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

  const robotsCredited = robotsInfo.incomplete ? 0 : robotsInfo.allowed.length;
  let foundScore = 30 + (robotsCredited / AI_BOTS.length) * 50;
  if (hasSitemap) foundScore += 12;
  if (home.ok) foundScore += 8;
  const foundOk = foundScore >= 70;
  const foundNote = robotsInfo.incomplete
    ? "robots.txt could not be fully evaluated for this URL — crawler access is not assumed."
    : robotsInfo.unknown?.length
    ? "Some robots.txt rules could not be evaluated. Crawler access is credited only where rules parsed cleanly — not as site-wide permission."
    : robotsInfo.blocked.length
    ? `robots.txt disallows ${robotsInfo.blocked.slice(0, 3).join(", ")}${robotsInfo.blocked.length > 3 ? " +more" : ""} from fetching this URL — that is a path rule, not proof the whole site is hidden.`
    : robotsInfo.partial?.length
      ? "This URL is allowed for listed crawlers, but robots.txt also has other path rules — accessibility of the rest of the site is not assumed."
      : hasSitemap
        ? "Listed AI crawlers may fetch this URL and a sitemap is live — that is a discoverability signal, not a crawl of every path."
        : sitemapWasHtml
          ? "Listed AI crawlers may fetch this URL, but the sitemap response was HTML (a soft 404 or a challenge page), so it was not counted."
          : "Listed AI crawlers may fetch this URL, but no sitemap was found — including Sitemap: links in robots.txt.";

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
    pillar("transact", "🛒", "Bought", "Are agent-checkout signals present?", buyScore, buyOk, buyNote),
  ];

  const total = Math.round(findings.reduce((sum, item) => sum + item.score, 0) / findings.length);
  const gap = Math.max(3, Math.min(48, 88 - total));
  const verdict =
    total >= 80
      ? protocol
        ? `An AI agent could discover ${clean} and a published ${protocolLabel} profile was detected. That is a commerce-protocol signal, not a completed or guaranteed purchase.`
        : buyOk
          ? `An AI agent could discover ${clean} and checkout-related signals scored well. This scan did not complete a purchase and does not prove an agent can check out.`
          : `An AI agent could discover ${clean} and catalog signals scored well. Agent checkout was not verified.`
      : total >= 60
        ? `An AI agent found ${clean} but some catalog or checkout signals were weak or missing.`
        : foundScore < 55
          ? `An AI agent struggled to even see ${clean} — discoverability signals are weak.`
          : `An AI agent saw ${clean} but recommendation or catalog signals were not strong enough to treat checkout as likely.`;

  return { clean, total, gap, findings, verdict, isShopify };
}
