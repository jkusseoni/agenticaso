import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRobots, matchRobotsWildcard, normalizeRobotsOctets, ROBOTS_LIMITS, scanStore } from "../scan.js";
import {
  commerceProtocolFrom,
  isSitemapDocument,
  isUsableLlms,
  pickProductUrl,
  sitemapUrlsFromRobots,
} from "../signals.js";
import { decodeHttpBody } from "../safe-fetch.js";
import zlib from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function headers(type) {
  return {
    get(name) {
      return String(name).toLowerCase() === "content-type" ? type : null;
    },
  };
}

function respond(url, body) {
  return { ok: body.ok, status: body.status, text: body.text, headers: body.headers, finalUrl: body.finalUrl || url };
}

function router(routes) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const hit = routes.find((route) => route.test.test(url));
    if (!hit) return respond(url, { ok: false, status: 404, text: "", headers: headers("text/plain") });
    return respond(url, hit.body);
  };
  return { calls, fetchFn };
}

const longHome = `<html><body><p>${"word ".repeat(120)}</p></body></html>`;

test("an HTML llms.txt soft-404 is not a valid llms.txt", async () => {
  const { fetchFn } = router([
    { test: /\/llms\.txt$/, body: { ok: true, status: 200, text: "<!DOCTYPE html><html><body>product http allow company agent</body></html>", headers: headers("text/html") } },
    { test: /\/$/, body: { ok: true, status: 200, text: longHome, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://aurela.example/", { fetchFn });
  const understood = result.findings.find((item) => item.key === "understand");
  assert.equal(understood.score, 20);
  assert.match(understood.note, /No product schema or llms\.txt/);
  assert.equal(result.revenue, undefined);
});

test("plain-text llms.txt still counts, and a doctype does not", () => {
  const text = "# Store\n\nWe sell product details at https://shop.example/products/soap\n";
  assert.equal(isUsableLlms({ ok: true, text, headers: headers("text/plain") }), true);
  assert.equal(isUsableLlms({ ok: true, text: `<!DOCTYPE html><html>${text}</html>`, headers: headers("text/plain") }), false);
  assert.equal(isUsableLlms({ ok: true, text, headers: headers("text/html; charset=utf-8") }), false);
});

test("product schema on a sampled product page counts when the homepage has none", async () => {
  const home = `<html><head><title>Millet shop title</title><meta name="description" content="Organic millets and spices from a small brand."></head><body><a href="/products/jeera-seeds">Jeera</a><p>${"millet ".repeat(80)}</p></body></html>`;
  const product = `<html><head></head><body><script type="application/ld+json">{"@type":"Product","name":"Jeera","offers":{"@type":"Offer","price":"120"},"aggregateRating":{"@type":"AggregateRating","ratingValue":"4.8"}}</script></body></html>`;
  const { calls, fetchFn } = router([
    { test: /\/products\/jeera-seeds$/, body: { ok: true, status: 200, text: product, headers: headers("text/html") } },
    { test: /\/$/, body: { ok: true, status: 200, text: home, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://millet.example/", { fetchFn });
  assert.ok(calls.some((url) => url.endsWith("/products/jeera-seeds")));
  const understood = result.findings.find((item) => item.key === "understand");
  const recommended = result.findings.find((item) => item.key === "recommend");
  const bought = result.findings.find((item) => item.key === "transact");
  assert.equal(understood.score, 66);
  assert.match(understood.note, /product schema or llms\.txt/);
  assert.equal(recommended.score, 70);
  assert.equal(bought.score, 38);
  assert.match(bought.note, /Offer\/price data is present/);
  assert.doesNotMatch(bought.note, /ACP agent-checkout rails/);
  assert.equal(result.revenue, undefined);
  assert.equal(result.gap, 22);
});

test("a collection product link is sampled when products.json has no handle", async () => {
  const home = `<html><body><a href="/collections/millets/products/jeera-seeds-organic">Buy</a><p>${"word ".repeat(80)}</p></body></html>`;
  const { calls, fetchFn } = router([
    { test: /\/collections\/millets\/products\/jeera-seeds-organic$/, body: { ok: true, status: 200, text: "<html><title>Jeera product title</title><body>in stock</body></html>", headers: headers("text/html") } },
    { test: /\/$/, body: { ok: true, status: 200, text: home, headers: headers("text/html") } },
  ]);
  await scanStore("https://millet.example/", { fetchFn });
  assert.ok(calls.some((url) => url.includes("/collections/millets/products/jeera-seeds-organic")));
});

test("Shopify alone does not add the old agent-checkout bonus", async () => {
  const home = `<html><head><title>Pickle store title</title></head><body>cdn.shopify.com add to cart<p>${"word ".repeat(40)}</p></body></html>`;
  const { fetchFn } = router([
    { test: /products\.json/, body: { ok: true, status: 200, text: JSON.stringify({ products: [{ id: 1, title: "Seed", handle: "seed" }] }), headers: headers("application/json") } },
    { test: /\/\.well-known\/ucp$/, body: { ok: true, status: 200, text: "<!DOCTYPE html><html>homepage</html>", headers: headers("text/html") } },
    { test: /\/products\/seed$/, body: { ok: true, status: 200, text: "<html><body>seed</body></html>", headers: headers("text/html") } },
    { test: /\/$/, body: { ok: true, status: 200, text: home, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://pickle.example/", { fetchFn });
  const bought = result.findings.find((item) => item.key === "transact");
  assert.equal(result.isShopify, true);
  assert.equal(bought.score, 48);
  assert.match(bought.note, /Shopify was detected/);
  assert.match(bought.note, /not assumed/);
  assert.doesNotMatch(bought.note, /you're on the ACP/i);
});

test("a verified UCP profile is what earns the checkout points", async () => {
  const home = `<html><head><title>Pickle store title</title></head><body>cdn.shopify.com add to cart</body></html>`;
  const ucp = JSON.stringify({ ucp: { version: "2026-08-25", services: { "dev.ucp.shopping": [{ version: "2026-08-25" }] } } });
  const { calls, fetchFn } = router([
    { test: /products\.json/, body: { ok: true, status: 200, text: JSON.stringify({ products: [{ id: 1, title: "Seed", handle: "seed" }] }), headers: headers("application/json") } },
    { test: /\/\.well-known\/ucp$/, body: { ok: true, status: 200, text: ucp, headers: headers("application/json") } },
    { test: /\/$/, body: { ok: true, status: 200, text: home, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://pickle.example/", { fetchFn });
  const bought = result.findings.find((item) => item.key === "transact");
  assert.equal(bought.score, 74);
  assert.match(bought.note, /UCP discovery profile verified \(2026-08-25\)/);
  assert.equal(calls.some((url) => url.endsWith("/.well-known/acp.json")), false);
});

test("HTML at /sitemap.xml is ignored and a robots.txt Sitemap: target is used", async () => {
  const robots = "User-agent: *\nDisallow:\n\nSitemap: https://shop.example/sitemap_index.xml\n";
  const index = `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://shop.example/product-sitemap.xml</loc></sitemap></sitemapindex>`;
  const { calls, fetchFn } = router([
    { test: /\/robots\.txt$/, body: { ok: true, status: 200, text: robots, headers: headers("text/plain") } },
    { test: /\/sitemap\.xml$/, body: { ok: true, status: 200, text: "<!DOCTYPE html><html>challenge</html>", headers: headers("text/html") } },
    { test: /\/sitemap_index\.xml$/, body: { ok: true, status: 200, text: index, headers: headers("application/xml") } },
    { test: /\/$/, body: { ok: true, status: 200, text: longHome, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://shop.example/", { fetchFn });
  assert.ok(calls.includes("https://shop.example/sitemap_index.xml"));
  const found = result.findings.find((item) => item.key === "discover");
  assert.match(found.note, /sitemap is live/);
});

test("a homepage returned for every sitemap URL is not counted as a sitemap", async () => {
  const { fetchFn } = router([
    { test: /sitemap/i, body: { ok: true, status: 200, text: "<!DOCTYPE html><html>home</html>", headers: headers("text/html") } },
    { test: /\/$/, body: { ok: true, status: 200, text: longHome, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://shop.example/", { fetchFn });
  const found = result.findings.find((item) => item.key === "discover");
  assert.match(found.note, /response was HTML/);
  assert.doesNotMatch(found.note, /sitemap is live/);
});

test("HTML robots.txt is not parsed as crawler rules", async () => {
  const { fetchFn } = router([
    { test: /\/robots\.txt$/, body: { ok: true, status: 200, text: "<!DOCTYPE html>\nDisallow: /\n", headers: headers("text/html") } },
    { test: /\/$/, body: { ok: true, status: 200, text: longHome, headers: headers("text/html") } },
  ]);
  const result = await scanStore("https://shop.example/", { fetchFn });
  const found = result.findings.find((item) => item.key === "discover");
  assert.doesNotMatch(found.note, /blocks/);
});

test("product page sampling stays inside the time budget", async () => {
  const home = `<html><body><a href="/products/seed">Seed</a><p>${"word ".repeat(40)}</p></body></html>`;
  const { calls, fetchFn } = router([
    { test: /\/$/, body: { ok: true, status: 200, text: home, headers: headers("text/html") } },
  ]);
  await scanStore("https://shop.example/", { fetchFn, budgetMs: 0 });
  assert.equal(calls.some((url) => /\/products\/[^?]+/.test(url)), false);
});

test("private and obfuscated scan targets never call fetch", async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return { ok: true, status: 200, text: "x", headers: headers("text/plain") };
  };
  for (const input of ["http://127.0.0.1", "http://2130706433", "http://169.254.169.254", "http://10.0.0.5", "http://localhost", "https://example.com:8443"]) {
    const result = await scanStore(input, { fetchFn });
    assert.ok(result.error, input);
  }
  assert.equal(calls, 0);
});

test("sitemap helpers accept gzip-decoded XML and same-site Sitemap lines", () => {
  const xml = `<?xml version="1.0"?><urlset><url><loc>https://shop.example/products/a</loc></url></urlset>`;
  const text = decodeHttpBody(zlib.gzipSync(Buffer.from(xml)), { "content-encoding": "gzip" });
  assert.equal(isSitemapDocument({ ok: true, text, headers: headers("application/gzip") }), true);
  assert.equal(isSitemapDocument({ ok: true, text: "<!DOCTYPE html><html><loc>https://x</loc></html>", headers: headers("text/html") }), false);
  assert.deepEqual(sitemapUrlsFromRobots("Sitemap: https://shop.example/sitemap_index.xml\nSitemap: https://cdn.example/map.xml\nSitemap: https://shop.example:8443/nope.xml\n", "https://shop.example"), [
    "https://shop.example/sitemap_index.xml",
  ]);
  assert.equal(
    pickProductUrl("https://shop.example", {
      html: `<a href="/collections/a/products/from-home">x</a>`,
      productsJsonText: JSON.stringify({ products: [{ handle: "from-feed" }] }),
    }),
    "https://shop.example/products/from-feed"
  );
  assert.equal(commerceProtocolFrom({ ok: true, text: "<!DOCTYPE html><html>{\"ucp\":{}}</html>", headers: headers("text/html") }), null);
  assert.deepEqual(
    commerceProtocolFrom({ ok: true, text: JSON.stringify({ ucp: { version: "2026-08-25" } }), headers: headers("application/json") }).kind,
    "ucp"
  );
});

test("the report screen does not present a fabricated rupee figure", () => {
  const page = fs.readFileSync(path.join(root, "app/page.js"), "utf8");
  assert.equal(page.includes("Monthly revenue at risk"), false);
  assert.match(page, /not a revenue estimate/);
  assert.doesNotMatch(page, /completes the sale/i);
  assert.doesNotMatch(page, /so an agent can complete the purchase/i);
  assert.doesNotMatch(page, /completing checkouts/i);
  assert.doesNotMatch(page, /Trying to complete a checkout as an agent/i);
  assert.doesNotMatch(page, /We make you the purchase/i);
});

test("robots.txt uses the most specific user-agent group and longest path rule", () => {
  const text = [
    "User-agent: *",
    "Disallow: /",
    "",
    "User-agent: GPTBot",
    "Allow: /",
    "Disallow: /private",
    "",
    "User-agent: ClaudeBot",
    "User-agent: Amazonbot",
    "Disallow: /admin",
    "Allow: /admin/public",
  ].join("\n");
  const gpt = analyzeRobots(text, { path: "/", bots: ["GPTBot", "ClaudeBot", "PerplexityBot"] });
  assert.equal(gpt.blocked.includes("PerplexityBot"), true);
  assert.equal(gpt.allowed.includes("GPTBot"), true);
  assert.equal(gpt.allowed.includes("ClaudeBot"), true);
  const admin = analyzeRobots(text, { path: "/admin", bots: ["ClaudeBot"] });
  assert.equal(admin.blocked.includes("ClaudeBot"), true);
  const adminPublic = analyzeRobots(text, { path: "/admin/public", bots: ["ClaudeBot"] });
  assert.equal(adminPublic.allowed.includes("ClaudeBot"), true);
  assert.equal(adminPublic.partial.includes("ClaudeBot"), true);
});

test("empty Disallow allows the path; equal-length Allow wins over Disallow", () => {
  const empty = analyzeRobots("User-agent: *\nDisallow:\n", { path: "/", bots: ["GPTBot"] });
  assert.equal(empty.allowed.includes("GPTBot"), true);
  assert.equal(empty.blocked.includes("GPTBot"), false);
  const tie = analyzeRobots("User-agent: *\nDisallow: /shop\nAllow: /shop\n", { path: "/shop", bots: ["GPTBot"] });
  assert.equal(tie.allowed.includes("GPTBot"), true);
  const wildcard = analyzeRobots("User-agent: *\nDisallow: /tmp*\nAllow: /tmp/ok.html$\n", {
    path: "/tmp/ok.html",
    bots: ["GPTBot"],
  });
  assert.equal(wildcard.allowed.includes("GPTBot"), true);
});

const PURCHASE_DENIAL_PHRASES = [
  /\bnot a completed or guaranteed purchase\b/gi,
  /\bnot a completed purchase\b/gi,
  /\bnot a guaranteed purchase\b/gi,
  /\bnot a guaranteed checkout\b/gi,
  /\bthis scan did not complete a purchase\b/gi,
  /\bdid not complete a purchase\b/gi,
  /\bdoes not prove an agent can check out\b/gi,
  /\bagent checkout was not verified\b/gi,
  /\bcheckout was not verified\b/gi,
];

function containsUnsupportedPurchaseClaim(text) {
  let rest = String(text);
  for (const re of PURCHASE_DENIAL_PHRASES) rest = rest.replace(re, " ");
  return (
    /\bcould complete a purchase\b/i.test(rest) ||
    /\bcompleted a purchase\b/i.test(rest) ||
    /\bguaranteed purchase\b/i.test(rest) ||
    /\bguaranteed checkout\b/i.test(rest) ||
    /\bcheckout has been verified\b/i.test(rest)
  );
}

function assertNoUnsupportedPurchaseClaim(text) {
  assert.equal(containsUnsupportedPurchaseClaim(text), false, String(text));
}

const catalogHome = `<html><head><title>Shop title here</title><meta name="description" content="Organic millets and spices from a small brand."><meta property="og:title" content="Shop"></head><body><script type="application/ld+json">{"@type":["Product","Organization"],"name":"Jeera","offers":{"@type":"Offer","price":"120"},"aggregateRating":{"@type":"AggregateRating","ratingValue":"4.8"},"review":{"@type":"Review","reviewBody":"Great"}}</script><a href="/cart">cart</a><p>${"millet ".repeat(80)}</p></body></html>`;
const sitemapXml = `<?xml version="1.0"?><urlset><url><loc>https://shop.example/products/a</loc></url></urlset>`;
const llmsTxt = "# Store\n\nWe sell product details at https://shop.example/products/soap\n";
const productsJson = JSON.stringify({ products: [{ id: 1, title: "Seed", handle: "seed" }] });
const ucpJson = JSON.stringify({ ucp: { version: "2026-08-25", services: { "dev.ucp.shopping": [{ version: "2026-08-25" }] } } });

function catalogRouter({ protocol = false, sitemap = true, llms = true, feed = true, home = catalogHome } = {}) {
  return async (url) => {
    if (protocol && String(url).includes("/.well-known/ucp")) {
      return { ok: true, status: 200, text: ucpJson, headers: headers("application/json") };
    }
    if (sitemap && /\/sitemap\.xml$/.test(url)) {
      return { ok: true, status: 200, text: sitemapXml, headers: headers("application/xml") };
    }
    if (llms && /\/llms\.txt$/.test(url)) {
      return { ok: true, status: 200, text: llmsTxt, headers: headers("text/plain") };
    }
    if (feed && /products\.json/.test(url)) {
      return { ok: true, status: 200, text: productsJson, headers: headers("application/json") };
    }
    if (/\/$/.test(url)) {
      return { ok: true, status: 200, text: home, headers: headers("text/html") };
    }
    return { ok: false, status: 404, text: "", headers: headers("text/plain") };
  };
}

test("low-score verdict does not claim a completed purchase", async () => {
  const result = await scanStore("https://hidden.example/", {
    fetchFn: async (url) => {
      if (/\/robots\.txt$/.test(url)) {
        return { ok: true, status: 200, text: "User-agent: *\nDisallow: /\n", headers: headers("text/plain") };
      }
      if (/\/$/.test(url)) {
        return { ok: true, status: 200, text: "<html><body>x</body></html>", headers: headers("text/html") };
      }
      return { ok: false, status: 404, text: "", headers: headers("text/plain") };
    },
  });
  assert.ok(result.total < 60);
  assert.equal(result.findings.find((item) => item.key === "transact").ok, false);
  assert.match(result.verdict, /struggled to even see|signals were not strong/i);
  assertNoUnsupportedPurchaseClaim(result.verdict);
});

test("mid-score verdict with commerce evidence does not claim a completed purchase", async () => {
  const home = `<html><head><title>Shop title here</title></head><body><script type="application/ld+json">{"@type":"Product","name":"Jeera","aggregateRating":{"@type":"AggregateRating","ratingValue":"4.8"}}</script><p>${"word ".repeat(80)}</p></body></html>`;
  const result = await scanStore("https://mid.example/", {
    fetchFn: catalogRouter({ protocol: true, sitemap: true, llms: false, feed: false, home }),
  });
  const bought = result.findings.find((item) => item.key === "transact");
  assert.ok(result.total >= 60 && result.total < 80, `expected mid band, got ${result.total}`);
  assert.equal(bought.ok, false);
  assert.match(bought.note, /UCP discovery profile verified/);
  assert.match(result.verdict, /weak or missing/i);
  assertNoUnsupportedPurchaseClaim(result.verdict);
});

test("high-score verdict with buyOk does not claim a completed purchase", async () => {
  const result = await scanStore("https://ready.example/", {
    fetchFn: catalogRouter({ protocol: true, sitemap: true, llms: true, feed: true }),
  });
  const bought = result.findings.find((item) => item.key === "transact");
  assert.ok(result.total >= 80, `expected high band, got ${result.total}`);
  assert.equal(bought.ok, true);
  assert.match(bought.note, /UCP discovery profile verified/);
  assert.match(result.verdict, /commerce-protocol signal/i);
  assert.match(result.verdict, /not a completed or guaranteed purchase/i);
  assertNoUnsupportedPurchaseClaim(result.verdict);
});

test("honesty helper rejects affirmative claims and accepts explicit denials", () => {
  assert.equal(containsUnsupportedPurchaseClaim("An AI agent could complete a purchase."), true);
  assert.equal(containsUnsupportedPurchaseClaim("This is a guaranteed purchase."), true);
  assert.equal(containsUnsupportedPurchaseClaim("This offers guaranteed checkout."), true);
  assert.equal(
    containsUnsupportedPurchaseClaim("That is a commerce-protocol signal, not a completed or guaranteed purchase."),
    false
  );
  assert.equal(containsUnsupportedPurchaseClaim("Agent checkout was not verified."), false);
  assert.equal(
    containsUnsupportedPurchaseClaim("This is not a guaranteed purchase. An agent could complete a purchase."),
    true
  );
});

test("high-score verdict without buyOk does not claim checkout capability", async () => {
  const result = await scanStore("https://catalog.example/", {
    fetchFn: catalogRouter({ protocol: false, sitemap: true, llms: true, feed: true }),
  });
  const bought = result.findings.find((item) => item.key === "transact");
  assert.ok(result.total >= 80, `expected high band, got ${result.total}`);
  assert.equal(bought.ok, false);
  assert.doesNotMatch(bought.note, /UCP discovery profile verified/);
  assert.match(result.verdict, /was not verified/i);
  assertNoUnsupportedPurchaseClaim(result.verdict);
});

test("robots matching stays bounded and treats incomplete rules as unknown", () => {
  const longStar = `User-agent: *\nDisallow: ${"*".repeat(8)}${"a".repeat(20)}\n`;
  const many = Array.from({ length: 12 }, (_, i) => `User-agent: Bot${i}\nDisallow: /x*\n`).join("\n");
  const huge = "User-agent: *\n" + Array.from({ length: ROBOTS_LIMITS.maxLines + 10 }, () => "Disallow: /a*\n").join("");
  const wild = matchRobotsWildcard("/tmp*", "/tmp/ok.html", ROBOTS_LIMITS.maxMatchOpsPerPattern);
  assert.equal(wild.matched, true);
  assert.equal(wild.exhausted, false);
  const end = matchRobotsWildcard("/tmp/ok.html$", "/tmp/ok.html", ROBOTS_LIMITS.maxMatchOpsPerPattern);
  assert.equal(end.matched, true);
  const ops = matchRobotsWildcard(`${"*a".repeat(8)}`, "b".repeat(200), 40);
  assert.equal(ops.exhausted, true);
  assert.ok(ops.ops <= 41);
  const incomplete = analyzeRobots(huge, { path: "/", bots: ["GPTBot"] });
  assert.equal(incomplete.incomplete, true);
  assert.equal(incomplete.allowed.includes("GPTBot"), false);
  assert.equal(incomplete.unknown.includes("GPTBot"), true);
  const repeated = analyzeRobots(longStar + many, { path: "/xa", bots: ["GPTBot"] });
  assert.ok(repeated.workOps <= ROBOTS_LIMITS.maxTotalMatchOps);
  const comment = analyzeRobots("User-agent: *\nDisallow: /secret # ignore me\n", { path: "/secret", bots: ["GPTBot"] });
  assert.equal(comment.blocked.includes("GPTBot"), true);
  const encoded = analyzeRobots("User-agent: *\nDisallow: /foo%2Fbar\n", { path: "/foo/bar", bots: ["GPTBot"] });
  assert.equal(encoded.blocked.includes("GPTBot"), false);
  assert.equal(encoded.allowed.includes("GPTBot"), true);
  const query = analyzeRobots("User-agent: *\nDisallow: /search\n", { path: "/search?q=1", bots: ["GPTBot"] });
  assert.equal(query.blocked.includes("GPTBot"), true);
  const malformed = analyzeRobots("User-agent: *\nDisallow: /%\n", { path: "/", bots: ["GPTBot"] });
  assert.equal(malformed.unknown.includes("GPTBot"), true);
  assert.equal(malformed.allowed.includes("GPTBot"), false);
  const merged = analyzeRobots("User-agent: GPTBot\nDisallow: /a\n\nUser-agent: GPTBot\nAllow: /a\n", { path: "/a", bots: ["GPTBot"] });
  assert.equal(merged.allowed.includes("GPTBot"), true);
});

test("encoded asterisk cannot broaden an Allow against a site-wide Disallow", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /%2A\n";
  const wide = analyzeRobots(text, { path: "/secret", bots: ["GPTBot"] });
  assert.equal(wide.blocked.includes("GPTBot"), true);
  assert.equal(wide.allowed.includes("GPTBot"), false);
  const literal = analyzeRobots(text, { path: "/%2A", bots: ["GPTBot"] });
  assert.equal(literal.allowed.includes("GPTBot"), true);
});

test("encoded dollar sign cannot create an end anchor", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /file.html%24\n";
  const html = analyzeRobots(text, { path: "/file.html", bots: ["GPTBot"] });
  assert.equal(html.blocked.includes("GPTBot"), true);
  const encoded = analyzeRobots(text, { path: "/file.html%24", bots: ["GPTBot"] });
  assert.equal(encoded.allowed.includes("GPTBot"), true);
});

test("encoded question mark cannot change query semantics", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /search%3Fq=1\n";
  const queried = analyzeRobots(text, { path: "/search?q=1", bots: ["GPTBot"] });
  assert.equal(queried.blocked.includes("GPTBot"), true);
  assert.equal(queried.allowed.includes("GPTBot"), false);
});

test("encoded slash remains distinct from a literal slash", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /foo%2Fbar\n";
  const slash = analyzeRobots(text, { path: "/foo/bar", bots: ["GPTBot"] });
  assert.equal(slash.blocked.includes("GPTBot"), true);
  const encoded = analyzeRobots(text, { path: "/foo%2Fbar", bots: ["GPTBot"] });
  assert.equal(encoded.allowed.includes("GPTBot"), true);
});

test("encoded hash is not a comment delimiter", () => {
  const blocked = analyzeRobots("User-agent: *\nDisallow: /a%23b\n", { path: "/a%23b", bots: ["GPTBot"] });
  assert.equal(blocked.blocked.includes("GPTBot"), true);
  const open = analyzeRobots("User-agent: *\nDisallow: /a%23b\n", { path: "/a", bots: ["GPTBot"] });
  assert.equal(open.allowed.includes("GPTBot"), true);
});

test("encoded percent is not recursively decoded", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /%252A\n";
  const starPath = analyzeRobots(text, { path: "/%2A", bots: ["GPTBot"] });
  assert.equal(starPath.blocked.includes("GPTBot"), true);
  const double = analyzeRobots(text, { path: "/%252A", bots: ["GPTBot"] });
  assert.equal(double.allowed.includes("GPTBot"), true);
  assert.equal(normalizeRobotsOctets("%252A").value, "%252A");
});

test("hex case and unreserved ASCII normalize without becoming syntax", () => {
  assert.equal(normalizeRobotsOctets("%2a").value, "%2A");
  assert.equal(normalizeRobotsOctets("%2A").value, "%2A");
  assert.equal(normalizeRobotsOctets("%41").value, "A");
  assert.equal(normalizeRobotsOctets("%2A").value.includes("*"), false);
  const mixed = analyzeRobots("User-agent: *\nDisallow: /x%2ab\n", { path: "/x%2Ab", bots: ["GPTBot"] });
  assert.equal(mixed.blocked.includes("GPTBot"), true);
});

test("non-ASCII UTF-8 is encoded consistently or unknown", () => {
  const norm = normalizeRobotsOctets("/café");
  assert.equal(norm.ok, true);
  assert.equal(norm.value, "/caf%C3%A9");
  const text = "User-agent: *\nDisallow: /café\n";
  const hit = analyzeRobots(text, { path: "/café", bots: ["GPTBot"] });
  assert.equal(hit.blocked.includes("GPTBot"), true);
  const miss = analyzeRobots(text, { path: "/cafe", bots: ["GPTBot"] });
  assert.equal(miss.allowed.includes("GPTBot"), true);
});

test("malformed percent sequences produce unknown, not allowed", () => {
  const bad = analyzeRobots("User-agent: *\nDisallow: /%\n", { path: "/", bots: ["GPTBot"] });
  assert.equal(bad.unknown.includes("GPTBot"), true);
  assert.equal(bad.allowed.includes("GPTBot"), false);
  const short = analyzeRobots("User-agent: *\nDisallow: /%2\n", { path: "/a", bots: ["GPTBot"] });
  assert.equal(short.unknown.includes("GPTBot"), true);
  assert.equal(short.allowed.includes("GPTBot"), false);
});

test("query strings do not participate in end-of-path matching", () => {
  const dollar = analyzeRobots("User-agent: *\nDisallow: /page$\n", { path: "/page?q=1", bots: ["GPTBot"] });
  assert.equal(dollar.blocked.includes("GPTBot"), true);
  const prefix = analyzeRobots("User-agent: *\nDisallow: /page\n", { path: "/page?q=1", bots: ["GPTBot"] });
  assert.equal(prefix.blocked.includes("GPTBot"), true);
  const other = analyzeRobots("User-agent: *\nDisallow: /page$\n", { path: "/pager", bots: ["GPTBot"] });
  assert.equal(other.allowed.includes("GPTBot"), true);
});

test("normalization cannot bypass pattern length or wildcard syntax limits", () => {
  const tooLong = `User-agent: *\nDisallow: /${"a".repeat(ROBOTS_LIMITS.maxPatternChars)}\n`;
  const longRule = analyzeRobots(tooLong, { path: "/", bots: ["GPTBot"] });
  assert.equal(longRule.unknown.includes("GPTBot"), true);
  assert.equal(longRule.allowed.includes("GPTBot"), false);
  const nineStars = `User-agent: *\nDisallow: ${"*".repeat(ROBOTS_LIMITS.maxStarsPerPattern + 1)}\n`;
  const stars = analyzeRobots(nineStars, { path: "/x", bots: ["GPTBot"] });
  assert.equal(stars.unknown.includes("GPTBot"), true);
  const encodedStars = `User-agent: *\nDisallow: /${"%2A".repeat(9)}\n`;
  const encoded = analyzeRobots(encodedStars, { path: "/x", bots: ["GPTBot"] });
  assert.equal(encoded.unknown.includes("GPTBot"), false);
  assert.equal(encoded.allowed.includes("GPTBot"), true);
});

test("matching-budget exhaustion receives zero crawler credit", () => {
  const target = "x".repeat(80);
  const perPattern = matchRobotsWildcard("*z$", target, 20);
  assert.equal(perPattern.exhausted, true);
  assert.equal(perPattern.matched, false);
  assert.ok(perPattern.ops > 20);

  const ok = matchRobotsWildcard("/public", "/public/item", 200);
  assert.equal(ok.matched, true);
  assert.equal(ok.exhausted, false);

  const rules = Array.from({ length: ROBOTS_LIMITS.maxRulesPerGroup }, () => "Disallow: *z$").join("\n");
  const result = analyzeRobots(`User-agent: *\n${rules}\n`, {
    path: `/${"x".repeat(800)}`,
    bots: ["GPTBot"],
  });
  assert.equal(result.incomplete, true);
  assert.equal(result.allowed.length, 0);
  assert.equal(result.unknown.includes("GPTBot"), true);
});

test("prefix 1: Disallow / blocks /", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /\n", { path: "/", bots: ["GPTBot"] });
  assert.equal(r.blocked.includes("GPTBot"), true);
  assert.equal(r.allowed.includes("GPTBot"), false);
});

test("prefix 2: Disallow / blocks /secret", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /\n", { path: "/secret", bots: ["GPTBot"] });
  assert.equal(r.blocked.includes("GPTBot"), true);
  assert.equal(r.allowed.includes("GPTBot"), false);
});

test("prefix 3: Disallow /admin blocks /admin/public", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /admin\n", { path: "/admin/public", bots: ["GPTBot"] });
  assert.equal(r.blocked.includes("GPTBot"), true);
});

test("prefix 4: Disallow /admin blocks /administrator", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /admin\n", { path: "/administrator", bots: ["GPTBot"] });
  assert.equal(r.blocked.includes("GPTBot"), true);
});

test("anchor 5-6: Disallow /admin$ blocks /admin only", () => {
  const exact = analyzeRobots("User-agent: *\nDisallow: /admin$\n", { path: "/admin", bots: ["GPTBot"] });
  assert.equal(exact.blocked.includes("GPTBot"), true);
  const nested = analyzeRobots("User-agent: *\nDisallow: /admin$\n", { path: "/admin/public", bots: ["GPTBot"] });
  assert.equal(nested.blocked.includes("GPTBot"), false);
  assert.equal(nested.allowed.includes("GPTBot"), true);
});

test("prefix 7: Disallow /admin/ does not block /administrator", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /admin/\n", { path: "/administrator", bots: ["GPTBot"] });
  assert.equal(r.blocked.includes("GPTBot"), false);
  assert.equal(r.allowed.includes("GPTBot"), true);
});

test("prefix 8: Disallow / with Allow /public permits /public and /public/item", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /public\n";
  const pub = analyzeRobots(text, { path: "/public", bots: ["GPTBot"] });
  assert.equal(pub.allowed.includes("GPTBot"), true);
  const item = analyzeRobots(text, { path: "/public/item", bots: ["GPTBot"] });
  assert.equal(item.allowed.includes("GPTBot"), true);
  const other = analyzeRobots(text, { path: "/secret", bots: ["GPTBot"] });
  assert.equal(other.blocked.includes("GPTBot"), true);
});

test("anchor 9: Disallow / with Allow /public$ permits /public but not /public/item", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /public$\n";
  const pub = analyzeRobots(text, { path: "/public", bots: ["GPTBot"] });
  assert.equal(pub.allowed.includes("GPTBot"), true);
  const item = analyzeRobots(text, { path: "/public/item", bots: ["GPTBot"] });
  assert.equal(item.blocked.includes("GPTBot"), true);
});

test("prefix 10: longer Allow /admin/public wins over Disallow /admin", () => {
  const text = "User-agent: *\nDisallow: /admin\nAllow: /admin/public\n";
  const r = analyzeRobots(text, { path: "/admin/public", bots: ["GPTBot"] });
  assert.equal(r.allowed.includes("GPTBot"), true);
  assert.equal(r.partial.includes("GPTBot"), true);
});

test("prefix 11: most specific Disallow /admin/public/private wins", () => {
  const text = "User-agent: *\nDisallow: /admin\nAllow: /admin/public\nDisallow: /admin/public/private\n";
  const open = analyzeRobots(text, { path: "/admin/public", bots: ["GPTBot"] });
  assert.equal(open.allowed.includes("GPTBot"), true);
  const priv = analyzeRobots(text, { path: "/admin/public/private", bots: ["GPTBot"] });
  assert.equal(priv.blocked.includes("GPTBot"), true);
});

test("wildcard 12-15: zero, multiple, prefix, and anchored leftover", () => {
  assert.equal(matchRobotsWildcard("/x*", "/x", 100).matched, true);
  assert.equal(matchRobotsWildcard("/x*", "/xyz", 100).matched, true);
  assert.equal(matchRobotsWildcard("/tmp*", "/tmp/ok.html", 100).matched, true);
  assert.equal(matchRobotsWildcard("/tmp/ok.html$", "/tmp/ok.html.bak", 100).matched, false);
  assert.equal(matchRobotsWildcard("/x*$", "/xyz", 100).matched, true);
  assert.equal(matchRobotsWildcard("/x$", "/xyz", 100).matched, false);
});

test("prefix 16: Disallow / with Allow /%2A still blocks /secret", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /\nAllow: /%2A\n", { path: "/secret", bots: ["GPTBot"] });
  assert.equal(r.blocked.includes("GPTBot"), true);
  assert.equal(r.allowed.includes("GPTBot"), false);
});

test("encoded 17-18: literal asterisk and dollar stay data", () => {
  const star = analyzeRobots("User-agent: *\nDisallow: /\nAllow: /%2A\n", { path: "/%2A", bots: ["GPTBot"] });
  assert.equal(star.allowed.includes("GPTBot"), true);
  const html = analyzeRobots("User-agent: *\nDisallow: /\nAllow: /file.html%24\n", { path: "/file.html", bots: ["GPTBot"] });
  assert.equal(html.blocked.includes("GPTBot"), true);
});

test("tie 19: equal-length Allow wins over Disallow", () => {
  const r = analyzeRobots("User-agent: *\nDisallow: /shop\nAllow: /shop\n", { path: "/shop", bots: ["GPTBot"] });
  assert.equal(r.allowed.includes("GPTBot"), true);
});

test("encoded octet length: %2F is one octet not three characters", () => {
  const text = "User-agent: *\nDisallow: /\nAllow: /x%2F\n";
  const encoded = analyzeRobots(text, { path: "/x%2F", bots: ["GPTBot"] });
  assert.equal(encoded.allowed.includes("GPTBot"), true);
  const slash = analyzeRobots(text, { path: "/x/", bots: ["GPTBot"] });
  assert.equal(slash.blocked.includes("GPTBot"), true);
});
