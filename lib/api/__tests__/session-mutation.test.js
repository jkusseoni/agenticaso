import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { rejectUntrustedSessionMutation, SESSION_MUTATION_MAX_BYTES } from "../session-mutation.js";

const production = {
  NODE_ENV: "production",
  NEXT_PUBLIC_SITE_URL: "https://agenticaso.test",
};

function request(headers, body = "{\"url\":\"https://example.com\"}") {
  return new Request("https://agenticaso.test/api/visibility/v2", {
    method: "POST",
    headers,
    body,
  });
}

test("a production same-origin JSON mutation is allowed and the body stays readable", async () => {
  const req = request({
    origin: "https://agenticaso.test",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  });
  assert.equal(await rejectUntrustedSessionMutation(req, { env: production }), null);
  assert.equal((await req.json()).url, "https://example.com");
});

test("cross-site browser mutations and untrusted origins are rejected", async () => {
  const crossSite = await rejectUntrustedSessionMutation(request({
    origin: "https://agenticaso.test",
    "sec-fetch-site": "cross-site",
    "content-type": "application/json",
  }, "{}"), { env: production });
  assert.equal(crossSite.status, 403);
  const forwarded = await rejectUntrustedSessionMutation(request({
    origin: "https://evil.example",
    "x-forwarded-host": "agenticaso.test",
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
  }, "{}"), { env: production });
  assert.equal(forwarded.status, 403);
  const missing = await rejectUntrustedSessionMutation(request({
    "content-type": "application/json",
  }, "{}"), { env: production });
  assert.equal(missing.status, 403);
});

test("production fails closed when the site origin is missing or invalid", async () => {
  const missing = await rejectUntrustedSessionMutation(request({
    origin: "https://agenticaso.test",
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
  }, "{}"), { env: { NODE_ENV: "production" } });
  assert.equal(missing.status, 503);
  const http = await rejectUntrustedSessionMutation(request({
    origin: "http://agenticaso.test",
    "content-type": "application/json",
    "sec-fetch-site": "same-origin",
  }, "{}"), { env: { NODE_ENV: "production", NEXT_PUBLIC_SITE_URL: "http://agenticaso.test" } });
  assert.equal(http.status, 503);
});

test("content type and body size are bounded", async () => {
  const form = await rejectUntrustedSessionMutation(request({
    origin: "https://agenticaso.test",
    "sec-fetch-site": "same-origin",
    "content-type": "application/x-www-form-urlencoded",
  }, "url=https://example.com"), { env: production });
  assert.equal(form.status, 415);
  const huge = await rejectUntrustedSessionMutation(request({
    origin: "https://agenticaso.test",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  }, JSON.stringify({ url: "x".repeat(SESSION_MUTATION_MAX_BYTES) })), { env: production });
  assert.equal(huge.status, 413);
});

test("a non-browser test request is unchanged outside production", async () => {
  const req = request({ "content-type": "application/json" });
  assert.equal(await rejectUntrustedSessionMutation(req, { env: { NODE_ENV: "test" } }), null);
});

test("session callers keep their existing request contracts", () => {
  const source = (file) => readFileSync(file, "utf8");
  const gated = [
    "app/api/billing/checkout/route.js",
    "app/api/billing/status/route.js",
    "app/api/visibility/route.js",
    "app/api/technical-reports/route.js",
    "app/api/audits/[id]/fixes/route.js",
    "app/api/alerts/route.js",
    "app/api/monitoring/route.js",
    "app/api/monitoring/[id]/route.js",
    "app/api/mcp/keys/route.js",
    "app/api/funnel/route.js",
    "app/api/lead/route.js",
    "app/api/lead/report/route.js",
    "lib/visibility/v2-http.js",
  ];
  for (const file of gated) {
    assert.equal(source(file).includes("rejectUntrustedSessionMutation"), true, file);
  }
  const cancel = source("app/api/billing/status/route.js");
  const cancelPost = cancel.slice(cancel.indexOf("export async function POST"));
  assert.ok(cancelPost.indexOf("rejectUntrustedSessionMutation") < cancelPost.indexOf("requireClerkUser"));
  const deletion = source("app/api/mcp/keys/[id]/route.js");
  assert.equal(deletion.includes("allowEmpty: true"), true);
  const scan = source("app/api/scan/route.js");
  assert.equal(scan.includes("rejectUntrustedSessionMutation"), false);
  assert.equal(scan.includes("readPublicScanBody"), true);
  const verify = source("app/api/lead/verify/route.js");
  assert.equal(verify.includes("application/x-www-form-urlencoded"), true);
  assert.equal(verify.includes("rejectUntrustedSessionMutation"), false);
  const paddle = source("app/api/webhooks/paddle/route.js");
  assert.equal(paddle.includes("rejectUntrustedSessionMutation"), false);
  assert.equal(source("lib/scan/public-guard.js").includes("PUBLIC_SCAN_MAX_BYTES = 4096"), true);
  assert.ok(SESSION_MUTATION_MAX_BYTES > 4096);
});
