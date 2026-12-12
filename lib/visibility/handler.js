// Visibility POST execution. Production route delegates with the request only.
// Optional request-scoped crawl/chat IO is for tests; never taken from the request body,
// environment, or a module-global registry.
// Clerk authenticates identity only. Client paid flags are never admission.
// Bounded body/URL checks run before database-backed billing work.
// Page fetch is SSRF-guarded. The per-user limit is stored in Postgres
// (RequestRateBucket), keyed on the user id so rotating domains does not reset it.

import { requireClerkUser } from "../db/auth-gate.js";
import { getPrisma } from "../db/prisma.js";
import {
  VISIBILITY_PER_HOUR,
  consumeHashedRateLimit,
  visibilityUserIdentity,
} from "../api/request-rate-limit.js";
import { clipText, parseVisibilityBody, readCappedJson, PUBLIC_BODY_MAX_BYTES } from "../http/read-json.js";
import { parsePublicHttpUrl, safeFetchText } from "../scan/safe-fetch.js";

function creditsConfig() {
  return {
    base: process.env.AICREDITS_BASE_URL,
    key: process.env.AICREDITS_API_KEY,
  };
}

const GEN_MODEL = "openai/gpt-4o-mini";
const SEARCH_MODEL = "perplexity/sonar";
const REASON_MODEL = "openai/gpt-4o-mini";
const UA = "Mozilla/5.0 (compatible; AgenticasoBot/1.0; +https://agenticaso.com/bot)";

function injectedFn(io, name) {
  return io && typeof io[name] === "function" ? io[name] : null;
}

function normBrand(s) { return String(s || "").toLowerCase().replace(/^www\./, "").replace(/\.(com|in|co|shop|store|net|org).*$/, "").trim(); }
function mentioned(answer, brand, domain) {
  const a = answer.toLowerCase(); const b = normBrand(brand); const d = domain.toLowerCase();
  if (d && a.includes(d)) return true;
  if (b && b.length >= 3 && a.includes(b)) return true;
  return false;
}
function extractCompetitors(answer, brand) {
  const b = normBrand(brand); const names = new Set();
  const re = /(?:\d+\.\s*|\*\*|\-\s+)([A-Z][A-Za-z0-9&'.\- ]{2,40})/g; let m;
  while ((m = re.exec(answer)) && names.size < 8) { const name = m[1].trim().replace(/\*+$/, ""); if (name && normBrand(name) !== b) names.add(name); }
  return [...names].slice(0, 5);
}

export async function handleVisibilityPost(req, io) {
  const crawlOverride = injectedFn(io, "crawl");
  const chatOverride = injectedFn(io, "chat");

  async function chat(model, messages, { web = false } = {}) {
    if (chatOverride) {
      return chatOverride(model, messages, { web });
    }
    const { base, key } = creditsConfig();
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, temperature: web ? 0.2 : 0.3, max_tokens: 700 }),
    });
    if (!res.ok) { const t = await res.text().catch(() => ""); throw new Error(`${model} ${res.status}: ${t.slice(0, 200)}`); }
    const data = await res.json();
    return data?.choices?.[0]?.message?.content || "";
  }

  async function siteSignals(url) {
    if (crawlOverride) {
      return crawlOverride(url);
    }
    try {
      const res = await safeFetchText(url, {
        timeoutMs: 8000,
        maxBytes: 512 * 1024,
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
      });
      const html = res.text || "";
      const pick = (re) => (html.match(re)?.[1] || "").replace(/\s+/g, " ").trim().slice(0, 300);
      const title = pick(/<title[^>]*>([^<]+)<\/title>/i);
      const desc = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i);
      const ogTitle = pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i);
      const ogDesc = pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)/i);
      const h1 = pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i).replace(/<[^>]+>/g, "");
      if (!res.ok) return { ok: false };
      const bodyText = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1200);
      return { title, desc: desc || ogDesc, ogTitle, h1, bodyText, ok: true };
    } catch { return { ok: false }; }
  }

  try {
    const capped = await readCappedJson(req, PUBLIC_BODY_MAX_BYTES);
    if (capped.error === "too_large") return Response.json({ error: "Request body too large." }, { status: 413 });
    if (capped.error) return Response.json({ error: "Send a valid store URL." }, { status: 422 });
    const parsed = parseVisibilityBody(capped.text);
    if (parsed.error) return Response.json({ error: "Send a valid store URL." }, { status: 422 });
    const pageUrl = parsePublicHttpUrl(parsed.body.url);
    if (!pageUrl) return Response.json({ error: "Send a valid store URL." }, { status: 422 });
    const domain = pageUrl.hostname.replace(/^www\./i, "");

    const gate = await requireClerkUser({ requirePaid: true, withBilling: true });
    if (!gate.ok) return gate.response;

    const { base, key } = creditsConfig();
    if (!base || !key) return Response.json({ error: "Server not configured." }, { status: 500 });

    const rate = await consumeHashedRateLimit(getPrisma(), {
      identity: visibilityUserIdentity(gate.userId),
      action: "visibility_user",
      limit: VISIBILITY_PER_HOUR,
    });
    if (!rate.ok) {
      return Response.json(
        { error: rate.unavailable ? "Visibility check is temporarily unavailable." : "Rate limit hit — try later." },
        { status: rate.unavailable ? 503 : 429 }
      );
    }

    const sig = await siteSignals(pageUrl.href);
    const contentBlob = sig.ok
      ? `Title: ${sig.title}\nOG Title: ${sig.ogTitle}\nDescription: ${sig.desc}\nH1: ${sig.h1}\nPage text: ${sig.bodyText}`
      : `(could not fetch site; only the domain is known: ${domain})`;

    const idPrompt = [
      { role: "system", content: "You identify a business from its website content. Return ONLY compact JSON: {\"brand\":\"...\",\"category\":\"...\",\"whatTheySell\":\"...\",\"isEcommerce\":true|false}. category = the product/service niche a shopper would search for. Base it on the ACTUAL content, not the domain spelling." },
      { role: "user", content: `Domain: ${domain}\n\n${contentBlob}\n\nIdentify the brand, its category, what it sells, and whether it's an e-commerce store selling physical products to consumers.` },
    ];
    let info = { brand: domain.split(".")[0], category: "", whatTheySell: "", isEcommerce: true };
    try { const raw = await chat(GEN_MODEL, idPrompt); info = { ...info, ...JSON.parse(raw.replace(/```json|```/g, "").trim()) }; } catch {}

    const brand = parsed.body.brand || clipText(info.brand, 80) || domain.split(".")[0];
    const category = info.category || "";

    const genPrompt = [
      { role: "system", content: "You generate realistic buyer search queries a shopper would ask an AI shopping assistant when looking to BUY in this category. Return ONLY a JSON array of 5 short query strings." },
      { role: "user", content: `Brand: ${brand}\nCategory: ${category}\nWhat they sell: ${info.whatTheySell}\nE-commerce: ${info.isEcommerce}\n\nGive 5 buyer queries a real customer in THIS category would ask. If NOT a consumer store (e.g. SaaS), make queries about that actual category. JSON array only.` },
    ];
    let queries = [];
    try { const raw = await chat(GEN_MODEL, genPrompt); queries = JSON.parse(raw.replace(/```json|```/g, "").trim()); }
    catch { queries = [`best ${category || brand} in India`, `top ${category || brand} brands`, `where to buy ${category || brand} online`, `${category || brand} reviews`, `affordable ${category || brand}`]; }
    queries = queries.filter(Boolean).slice(0, 5);

    const perQuery = await Promise.all(
      queries.map(async (q) => {
        const [webAns, memAns] = await Promise.all([
          chat(SEARCH_MODEL, [{ role: "system", content: "You are a helpful shopping assistant. Recommend specific real brands/stores with brief reasons." }, { role: "user", content: q }], { web: true }).catch((e) => `__ERR__ ${e.message}`),
          chat(REASON_MODEL, [{ role: "system", content: "You are a shopping assistant. Recommend specific brands you know. Be concrete." }, { role: "user", content: q }]).catch((e) => `__ERR__ ${e.message}`),
        ]);
        const webHit = !webAns.startsWith("__ERR__") && mentioned(webAns, brand, domain);
        const memHit = !memAns.startsWith("__ERR__") && mentioned(memAns, brand, domain);
        return { query: q, webMentioned: webHit, memMentioned: memHit, competitors: webAns.startsWith("__ERR__") ? [] : extractCompetitors(webAns, brand) };
      })
    );

    const n = perQuery.length || 1;
    const webCount = perQuery.filter((x) => x.webMentioned).length;
    const memCount = perQuery.filter((x) => x.memMentioned).length;
    const webSoV = Math.round((webCount / n) * 100);
    const memSoV = Math.round((memCount / n) * 100);
    const overall = Math.round(webSoV * 0.7 + memSoV * 0.3);

    const compCount = {};
    perQuery.forEach((x) => x.competitors.forEach((c) => { compCount[c] = (compCount[c] || 0) + 1; }));
    const topCompetitors = Object.entries(compCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, hits]) => ({ name, hits }));

    const verdict =
      overall >= 60 ? `AI assistants recommend ${brand} in most buyer searches — strong agentic visibility.` :
      overall >= 25 ? `AI assistants mention ${brand} sometimes, but often pick competitors first.` :
      `AI assistants almost never recommend ${brand} — you're invisible in agentic shopping right now.`;

    return Response.json({ domain, brand, category, whatTheySell: info.whatTheySell, isEcommerce: info.isEcommerce, overall, webSoV, memSoV, queriesRun: n, verdict, perQuery, topCompetitors });
  } catch (e) {
    console.error("visibility error:", e);
    return Response.json({ error: "Visibility check failed. Try again." }, { status: 500 });
  }
}
