import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { handleReconciliationRequest, reconciliationRequestGuards } from "../reconciliation-request.js";

const env = { NEXT_PUBLIC_SITE_URL: "https://agenticaso.test", NODE_ENV: "production" };

function request(body, headers = {}, { length = null } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("https://agenticaso.test/api/internal/monitoring/reconcile", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://agenticaso.test",
      "sec-fetch-site": "same-origin",
      ...(length === null ? { "content-length": String(Buffer.byteLength(text)) } : { "content-length": String(length) }),
      ...headers,
    },
    body: text,
  });
}

function db() {
  return {
    $queryRaw: async () => [{ count: 1 }],
  };
}

describe("reconciliation endpoint guards", () => {
  it("rejects a cross-site cookie request, the wrong content type, and an oversized body", async () => {
    assert.equal(reconciliationRequestGuards(request({}, { origin: "https://evil.test" }), env).status, 403);
    assert.equal(reconciliationRequestGuards(request({}, { "sec-fetch-site": "cross-site" }), env).status, 403);
    assert.equal(reconciliationRequestGuards(request({}, { "content-type": "text/plain" }), env).status, 415);
    const oversized = await handleReconciliationRequest(db(), request("{}", {}, { length: 5000 }), {
      userId: "operator-1", env,
    });
    assert.equal(oversized.status, 413);
    const missing = await handleReconciliationRequest(db(), request({ action: "release_unstarted" }), {
      userId: "", env, reconcile: async () => { throw new Error("must not run"); },
    });
    assert.equal(missing.status, 401);
  });

  it("ignores a client operator id and returns no evidence when reconciliation fails", async () => {
    let seen = null;
    const response = await handleReconciliationRequest(db(), request({
      action: "release_unstarted",
      operatorId: "attacker",
      evidence: ["secret-note"],
    }), {
      userId: "operator-1",
      env,
      reconcile: async (_db, body, opts) => {
        seen = { body, auth: await opts.getAuth() };
        throw new Error("postgres://user:password@db.example/app fence=abc evidence=secret-note");
      },
    });
    assert.equal(seen.auth.userId, "operator-1");
    assert.equal(seen.body.operatorId, "attacker");
    const text = await response.text();
    assert.equal(response.status, 503);
    assert.equal(text.includes("password"), false);
    assert.equal(text.includes("secret-note"), false);
    assert.equal(text.includes("fence"), false);
  });

  it("does not consult the cron secret", () => {
    const source = readFileSync("app/api/internal/monitoring/reconcile/route.js", "utf8");
    assert.equal(source.includes("CRON_SECRET"), false);
    assert.equal(source.includes("requireClerkUser"), true);
  });
});
