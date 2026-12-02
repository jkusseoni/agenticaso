import assert from "node:assert/strict";
import test from "node:test";
import { siteSignals } from "../audit.js";
import { scoreFound, scoreUnderstood } from "../intelligence/scoring.js";
import { providerBudgetStorage } from "../provider-budget.js";
import { buildSiteContext } from "../visibility-v2.js";

const PUBLIC_IP = "93.184.216.34";
const HTML = [
  "<title>Acme Mugs</title>",
  "<meta name=\"description\" content=\"Handmade mugs\">",
  "<meta property=\"og:title\" content=\"Acme\">",
  "<h1>Shop mugs</h1>",
  `<p>${"ceramic ".repeat(80)}</p>`,
].join("");

function publicLookup() {
  return async () => [{ address: PUBLIC_IP, family: 4 }];
}

function page(text = HTML, status = 200) {
  return async (url, record) => {
    assert.equal(record.address, PUBLIC_IP);
    assert.equal(url.protocol, "https:");
    return { status, headers: {}, text };
  };
}

test("reads public website metadata from a mocked public address", async () => {
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: publicLookup(),
    requestFn: page(),
  });
  assert.equal(sig.ok, true);
  assert.equal(sig.title, "Acme Mugs");
  assert.equal(sig.desc, "Handmade mugs");
  assert.equal(sig.ogTitle, "Acme");
  assert.equal(sig.h1, "Shop mugs");
  assert.ok(sig.bodyText.includes("ceramic"));
});

test("rejects a private IPv4 answer before requesting", async () => {
  let requested = false;
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: async () => [{ address: "10.1.2.3", family: 4 }],
    requestFn: async () => { requested = true; return { status: 200, headers: {}, text: HTML }; },
  });
  assert.equal(sig.ok, false);
  assert.equal(requested, false);
});

test("rejects a private IPv6 answer before requesting", async () => {
  let requested = false;
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: async () => [{ address: "fc00::1", family: 6 }],
    requestFn: async () => { requested = true; return { status: 200, headers: {}, text: HTML }; },
  });
  assert.equal(sig.ok, false);
  assert.equal(requested, false);
});

test("rejects mixed public and private DNS answers", async () => {
  let requested = false;
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: async () => [
      { address: PUBLIC_IP, family: 4 },
      { address: "192.168.1.20", family: 4 },
    ],
    requestFn: async () => { requested = true; return { status: 200, headers: {}, text: HTML }; },
  });
  assert.equal(sig.ok, false);
  assert.equal(requested, false);
});

test("rejects a redirect to localhost", async () => {
  let calls = 0;
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: publicLookup(),
    requestFn: async () => {
      calls += 1;
      return { status: 302, headers: { location: "https://127.0.0.1/latest" }, text: "" };
    },
  });
  assert.equal(sig.ok, false);
  assert.equal(calls, 1);
});

test("rejects a redirect to the metadata address", async () => {
  let calls = 0;
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: publicLookup(),
    requestFn: async () => {
      calls += 1;
      return { status: 302, headers: { location: "https://169.254.169.254/latest" }, text: "" };
    },
  });
  assert.equal(sig.ok, false);
  assert.equal(calls, 1);
});

test("rejects an HTTPS downgrade", async () => {
  let calls = 0;
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: publicLookup(),
    requestFn: async () => {
      calls += 1;
      return { status: 302, headers: { location: "http://shop.example/plain" }, text: "" };
    },
  });
  assert.equal(sig.ok, false);
  assert.equal(calls, 1);
});

test("stops when the metadata fetch exceeds its deadline", async () => {
  let requested = false;
  const started = Date.now();
  const sig = await siteSignals("https://shop.example/", {
    timeoutMs: 40,
    lookupFn: () => new Promise(() => {}),
    requestFn: async () => { requested = true; return { status: 200, headers: {}, text: HTML }; },
  });
  assert.equal(sig.ok, false);
  assert.equal(requested, false);
  assert.ok(Date.now() - started < 1000);
});

test("keeps Visibility V2 discoverability and content scores for the same signals", async () => {
  const sig = await siteSignals("https://shop.example/", {
    lookupFn: publicLookup(),
    requestFn: page(),
  });
  const ctx = buildSiteContext(sig, {});
  assert.equal(ctx.reachable, true);
  assert.equal(ctx.hasTitle, true);
  assert.equal(ctx.hasDescription, true);
  assert.equal(ctx.hasH1, true);
  assert.equal(ctx.hasOg, true);
  assert.equal(scoreFound(ctx).score, 45);
  const understood = 20 + 8 + 8 + 6 + 6 + (ctx.bodyTextLength >= 400 ? 8 : 0);
  assert.equal(scoreUnderstood(ctx).score, understood);
});

test("does not charge the provider budget for the website metadata fetch", async () => {
  let charges = 0;
  const db = {
    $transaction: async () => {
      charges += 1;
      return { ok: true };
    },
  };
  const sig = await providerBudgetStorage.run({
    scanId: "metadata-only",
    day: "2099-12-20",
    config: { enabled: true, centsPerCall: 5, dailyCents: 100, timeoutMs: 1000, maxRetries: 0 },
    db,
  }, () => siteSignals("https://shop.example/", {
    lookupFn: publicLookup(),
    requestFn: page(),
  }));
  assert.equal(sig.ok, true);
  assert.equal(charges, 0);
});
