import test from "node:test";
import assert from "node:assert/strict";
import { parseScanBody, parseVisibilityBody, readCappedJson } from "../read-json.js";
import { handlePublicScan } from "../../scan/http.js";

function requestWith(body, headers = {}) {
  return new Request("https://agenticaso.com/api/scan", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

test("rejects an oversized declared body before reading it", async () => {
  let reads = 0;
  const result = await readCappedJson({
    headers: { get: (name) => (name === "content-length" ? "99999" : null) },
    body: {
      getReader() {
        reads += 1;
        throw new Error("should not read");
      },
    },
  });
  assert.equal(result.error, "too_large");
  assert.equal(reads, 0);
});

test("stops reading once the streamed body passes the cap", async () => {
  const encoder = new TextEncoder();
  const chunks = [encoder.encode("a".repeat(3000)), encoder.encode("b".repeat(3000))];
  let index = 0;
  let cancelled = false;
  const result = await readCappedJson({
    headers: { get: () => null },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true };
            return { done: false, value: chunks[index++] };
          },
          releaseLock() {},
          async cancel() {
            cancelled = true;
          },
        };
      },
    },
  });
  assert.equal(result.error, "too_large");
  assert.equal(cancelled, true);
});

test("scan and visibility parsers cap url and brand", () => {
  assert.equal(parseScanBody(JSON.stringify({ url: "  https://shop.example/  " })).body.url, "https://shop.example/");
  assert.equal(parseScanBody(JSON.stringify({ url: "x".repeat(2049) })).error, "invalid");
  assert.equal(parseScanBody("[]").error, "invalid");
  const brand = parseVisibilityBody(JSON.stringify({ url: "https://shop.example", brand: `acme\n${"y".repeat(200)}` }));
  assert.equal(brand.body.brand.length, 80);
  assert.equal(brand.body.brand.startsWith("acme "), true);
  assert.equal(brand.body.brand.includes("\n"), false);
});

test("oversized and malformed scan bodies do not initialize Prisma", async () => {
  let prismaCalls = 0;
  const deps = {
    getPrisma: () => {
      prismaCalls += 1;
      throw new Error("database client must not initialize");
    },
    consumeRequestRateLimit: async () => {
      throw new Error("rate limit must not run");
    },
    scanStore: async () => {
      throw new Error("scan must not run");
    },
  };

  const oversized = await handlePublicScan(
    requestWith(JSON.stringify({ url: "https://example.com", pad: "z".repeat(5000) })),
    deps
  );
  assert.equal(oversized.status, 413);
  assert.equal(prismaCalls, 0);

  const malformed = await handlePublicScan(requestWith("not-json"), deps);
  assert.equal(malformed.status, 422);
  assert.equal(prismaCalls, 0);

  const invalidUrl = await handlePublicScan(requestWith(JSON.stringify({ url: [] })), deps);
  assert.equal(invalidUrl.status, 422);
  assert.equal(prismaCalls, 0);
});

test("the scan handler rate limits, rejects private targets, and hides revenue", async () => {
  const big = await handlePublicScan(requestWith(JSON.stringify({ url: "https://example.com", pad: "z".repeat(5000) })));
  assert.equal(big.status, 413);

  let scans = 0;
  const limited = await handlePublicScan(requestWith(JSON.stringify({ url: "https://example.com" }), {
    "x-vercel-forwarded-for": "203.0.113.8",
  }), {
    consumeRequestRateLimit: async () => ({ ok: false, limited: true }),
    scanStore: async () => {
      scans += 1;
      return {};
    },
  });
  assert.equal(limited.status, 429);
  assert.equal(scans, 0);

  const previousVercel = process.env.VERCEL;
  process.env.VERCEL = "1";
  let unavailable;
  try {
    unavailable = await handlePublicScan(requestWith(JSON.stringify({ url: "https://example.com" })), {
      getPrisma: () => ({ $queryRaw: async () => [{ count: 1 }] }),
      scanStore: async () => {
        scans += 1;
        return {};
      },
    });
  } finally {
    if (previousVercel == null) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
  }
  assert.equal(unavailable.status, 503);
  assert.equal(scans, 0);

  const ok = await handlePublicScan(requestWith(JSON.stringify({ url: "https://example.com" }), {
    "x-vercel-forwarded-for": "203.0.113.8",
  }), {
    consumeRequestRateLimit: async (_db, args) => {
      assert.equal(args.action, "public_scan");
      return { ok: true, count: 1 };
    },
    scanStore: async (url) => {
      scans += 1;
      assert.equal(url, "https://example.com");
      return { clean: "example.com", total: 40, gap: 48, findings: [], verdict: "v", isShopify: false };
    },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.revenue, undefined);
  assert.equal(body.clean, "example.com");
  assert.equal(scans, 1);

  const blocked = await handlePublicScan(requestWith(JSON.stringify({ url: "http://169.254.169.254" }), {
    "x-vercel-forwarded-for": "203.0.113.8",
  }), {
    consumeRequestRateLimit: async () => ({ ok: true, count: 1 }),
    scanStore,
  });
  assert.equal(blocked.status, 422);
});

async function scanStore(url) {
  const { scanStore: real } = await import("../../scan/scan.js");
  return real(url, { fetchFn: async () => { throw new Error("network"); } });
}
