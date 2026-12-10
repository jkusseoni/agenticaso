import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanStore } from "../scan.js";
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
});
