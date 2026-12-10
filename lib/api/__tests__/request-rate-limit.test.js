import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  consumeHashedRateLimit,
  consumeRequestRateLimit,
  trustedClientAddress,
  visibilityUserIdentity,
} from "../request-rate-limit.js";

function request(headers) {
  return new Request("https://agenticaso.com/api/scan", { headers });
}

test("only the platform-set forwarded-for header is a client address", () => {
  const vercel = { VERCEL: "1" };
  assert.equal(trustedClientAddress(request({ "x-forwarded-for": "1.2.3.4" }), vercel), null);
  assert.equal(trustedClientAddress(request({ "x-vercel-forwarded-for": "not-an-ip" }), vercel), null);
  assert.equal(trustedClientAddress(request({ "x-vercel-forwarded-for": "203.0.113.9, 10.0.0.1" }), vercel), "203.0.113.9");
  assert.equal(trustedClientAddress(request({}), vercel), null);
  assert.equal(trustedClientAddress(request({}), {}), "local-dev");
});

test("visibility limit identity is the user, not the domain", () => {
  assert.equal(visibilityUserIdentity("user_abc"), "user:user_abc");
  assert.equal(visibilityUserIdentity("user_abc"), visibilityUserIdentity("user_abc"));
});

test("a missing client address fails closed on Vercel without a database write", async () => {
  const previous = process.env.VERCEL;
  process.env.VERCEL = "1";
  try {
    let queries = 0;
    const db = {
      $queryRaw: async () => {
        queries += 1;
        return [{ count: 1 }];
      },
    };
    const result = await consumeRequestRateLimit(db, {
      request: request({ "x-forwarded-for": "203.0.113.9" }),
      action: "public_scan",
      limit: 30,
    });
    assert.equal(result.unavailable, true);
    assert.equal(queries, 0);
  } finally {
    if (previous == null) delete process.env.VERCEL;
    else process.env.VERCEL = previous;
  }
});

test("the bucket stores a hash and stops at the limit", async () => {
  const seen = [];
  const db = {
    $queryRaw: async (strings, ...values) => {
      seen.push({ sql: strings.join(" "), values });
      return seen.length === 1 ? [{ count: 1 }] : [];
    },
  };
  const req = request({ "x-vercel-forwarded-for": "203.0.113.9" });
  const allowed = await consumeRequestRateLimit(db, { request: req, action: "public_scan", limit: 30 });
  const limited = await consumeRequestRateLimit(db, { request: req, action: "public_scan", limit: 30 });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.count, 1);
  assert.equal(limited.limited, true);
  const hash = createHash("sha256").update("203.0.113.9").digest("hex");
  assert.equal(seen[0].values.includes(hash), true);
  assert.equal(seen[0].values.includes("203.0.113.9"), false);
  assert.match(seen[0].sql, /RequestRateBucket/);
  assert.match(seen[0].sql, /ON CONFLICT/);
});

test("database failures and bad arguments are unavailable, never in-memory", async () => {
  const db = {
    $queryRaw: async () => {
      throw new Error("connection refused");
    },
  };
  const down = await consumeHashedRateLimit(db, { identity: "user:abc", action: "visibility_user", limit: 20 });
  assert.equal(down.unavailable, true);
  assert.equal(down.ok, false);
  const bad = await consumeHashedRateLimit(db, { identity: "user:abc", action: "visibility_user", limit: 0 });
  assert.equal(bad.unavailable, true);
  const nodb = await consumeHashedRateLimit(null, { identity: "user:abc", action: "visibility_user", limit: 20 });
  assert.equal(nodb.unavailable, true);
});
