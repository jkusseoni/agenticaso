/** Pure checks for the public store scanner. No network. */

export function isHtmlDocument(text, contentType = "") {
  if (/(?:^|;\s*)(?:text\/html|application\/xhtml\+xml)\b/i.test(String(contentType || ""))) return true;
  const head = String(text || "").replace(/^\uFEFF/, "").slice(0, 2000).trimStart();
  return /^<!doctype\s+html\b/i.test(head) || /^<html[\s>]/i.test(head);
}

export function isUsableLlms(response) {
  if (!response?.ok) return false;
  const type = response.headers?.get?.("content-type") || "";
  const text = String(response.text || "");
  if (isHtmlDocument(text, type)) return false;
  if (text.length <= 20) return false;
  return /agent|allow|company|product|http/i.test(text);
}

export function isSitemapDocument(response) {
  if (!response?.ok) return false;
  const text = String(response.text || "").replace(/^\uFEFF/, "").trim();
  // Judge the body. A sitemap served as text/html still counts when it is XML.
  // A homepage or challenge page does not, even with status 200.
  if (!text || isHtmlDocument(text, "")) return false;
  return /<(?:urlset|sitemapindex)\b/i.test(text) && /<loc\b/i.test(text);
}

export function sameSite(left, right) {
  const host = (value) => {
    const hostname = value instanceof URL ? value.hostname : new URL(value).hostname;
    return hostname.replace(/^www\./i, "").toLowerCase();
  };
  try {
    return host(left) === host(right);
  } catch {
    return false;
  }
}

export function sitemapUrlsFromRobots(robotsText, origin) {
  let base;
  try {
    base = origin instanceof URL ? origin : new URL(origin);
  } catch {
    return [];
  }
  const out = [];
  for (const line of String(robotsText || "").split(/\r?\n/)) {
    const match = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
    if (!match) continue;
    let url;
    try {
      url = new URL(match[1], base);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (url.username || url.password) continue;
    if (url.port && !["80", "443"].includes(url.port)) continue;
    if (!sameSite(url, base)) continue;
    url.hash = "";
    if (!out.includes(url.href)) out.push(url.href);
  }
  return out.slice(0, 3);
}

function rememberProductUrl(candidates, raw, base) {
  let url;
  try {
    url = new URL(String(raw || "").replace(/&amp;/g, "&"), base);
  } catch {
    return;
  }
  if (url.origin !== base.origin && !sameSite(url, base)) return;
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (!/\/products?\/[^/?#]+/i.test(url.pathname)) return;
  if (/\/products\.json$/i.test(url.pathname)) return;
  url.hash = "";
  url.search = "";
  if (!candidates.includes(url.href)) candidates.push(url.href);
}

/**
 * One product URL is enough. Prefer a Shopify products.json handle, then a
 * sitemap loc, then an on-page link (including /collections/.../products/...).
 */
export function pickProductUrl(origin, { html = "", productsJsonText = "", sitemapText = "" } = {}) {
  let base;
  try {
    base = new URL(origin);
  } catch {
    return null;
  }
  const candidates = [];

  if (productsJsonText && !isHtmlDocument(productsJsonText, "")) {
    try {
      const data = JSON.parse(productsJsonText);
      const handle = (Array.isArray(data?.products) ? data.products : [])
        .find((product) => product && typeof product.handle === "string" && /^[a-z0-9][a-z0-9-]{0,200}$/i.test(product.handle.trim()))
        ?.handle
        ?.trim();
      if (handle) rememberProductUrl(candidates, `${base.origin}/products/${encodeURIComponent(handle)}`, base);
    } catch {
      /* products.json was not a feed */
    }
  }

  if (sitemapText && !isHtmlDocument(sitemapText, "")) {
    const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
    let match;
    while ((match = re.exec(sitemapText)) && candidates.length < 8) {
      rememberProductUrl(candidates, match[1], base);
    }
  }

  if (html) {
    const re = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
    let match;
    while ((match = re.exec(html)) && candidates.length < 12) {
      rememberProductUrl(candidates, match[1], base);
    }
  }

  candidates.sort((a, b) => {
    const rank = (href) => (new URL(href).pathname.startsWith("/products/") ? 0 : 1);
    return rank(a) - rank(b) || a.length - b.length;
  });
  return candidates[0] || null;
}

/**
 * A UCP or ACP discovery document. HTML soft-404s and bare Shopify mentions
 * do not count — the profile has to be JSON we can read.
 */
export function commerceProtocolFrom(response) {
  if (!response?.ok) return null;
  const type = response.headers?.get?.("content-type") || "";
  const text = String(response.text || "").replace(/^\uFEFF/, "").trim();
  if (!text || isHtmlDocument(text, type)) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  if (data.ucp && typeof data.ucp === "object" && !Array.isArray(data.ucp)) {
    const version = typeof data.ucp.version === "string" ? data.ucp.version.slice(0, 32) : "";
    const services = data.ucp.services && typeof data.ucp.services === "object" && !Array.isArray(data.ucp.services);
    if (version || services) return { kind: "ucp", version };
  }
  if (data.acp && typeof data.acp === "object" && !Array.isArray(data.acp)) {
    const version = typeof data.acp.version === "string" ? data.acp.version.slice(0, 32) : "";
    return { kind: "acp", version };
  }
  return null;
}

export function mergeSchema(left, right) {
  const details = {
    product: false,
    offer: false,
    rating: false,
    review: false,
    org: false,
    breadcrumb: false,
    faq: false,
  };
  for (const source of [left, right]) {
    if (!source) continue;
    for (const key of Object.keys(details)) {
      if (source[key]) details[key] = true;
    }
  }
  return details;
}
