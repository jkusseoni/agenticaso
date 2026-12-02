import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { POST, leadNotifyDeps } from "../../../app/api/lead/route.js";

const SOURCE = readFileSync(fileURLToPath(new URL("../../../app/api/lead/route.js", import.meta.url)), "utf8");
const PAGE = readFileSync(fileURLToPath(new URL("../../../app/page.js", import.meta.url)), "utf8");

function request(body, { bytes } = {}) {
  const payload = bytes == null ? JSON.stringify(body) : "x".repeat(bytes);
  return new Request("https://agenticaso.test/api/lead", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
  });
}

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("internal lead notification", () => {
  const originalSend = leadNotifyDeps.send;
  const originalRate = leadNotifyDeps.consumeRequestRateLimit;
  const previous = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    LEAD_NOTIFY_EMAIL: process.env.LEAD_NOTIFY_EMAIL,
  };

  it("keeps a URL-less landing capture on the internal route", async () => {
    const sent = [];
    leadNotifyDeps.consumeRequestRateLimit = async () => ({ ok: true, count: 1 });
    leadNotifyDeps.send = async (payload) => {
      sent.push(payload);
      return {};
    };
    process.env.RESEND_API_KEY = "test-key";
    process.env.LEAD_NOTIFY_EMAIL = "ops@example.com";
    try {
      const response = await POST(request({ email: "owner@example.com", source: "landing" }));
      assert.equal(response.status, 200);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].to, ["ops@example.com"]);
      assert.match(sent[0].text, /Scanned:\s+—/);
      assert.match(sent[0].text, /Source:\s+landing/);
      assert.equal(sent[0].text.includes("verification"), false);
      assert.equal(SOURCE.includes("ReportEmailLead"), false);
      assert.equal(SOURCE.includes("scanStore"), false);
      assert.equal(PAGE.includes('fetch("/api/lead"'), true);
      assert.equal(PAGE.includes('source="landing"'), true);
    } finally {
      leadNotifyDeps.send = originalSend;
      leadNotifyDeps.consumeRequestRateLimit = originalRate;
      restore("RESEND_API_KEY", previous.RESEND_API_KEY);
      restore("LEAD_NOTIFY_EMAIL", previous.LEAD_NOTIFY_EMAIL);
    }
  });

  it("returns 503 when notification configuration is missing and rejects bad input", async () => {
    let sends = 0;
    leadNotifyDeps.consumeRequestRateLimit = async () => ({ ok: true, count: 1 });
    leadNotifyDeps.send = async () => {
      sends += 1;
      return {};
    };
    delete process.env.RESEND_API_KEY;
    delete process.env.LEAD_NOTIFY_EMAIL;
    try {
      const missing = await POST(request({ email: "owner@example.com", source: "landing" }));
      assert.equal(missing.status, 503);
      process.env.RESEND_API_KEY = "test-key";
      process.env.LEAD_NOTIFY_EMAIL = "ops@example.com";
      const email = await POST(request({ email: `${"a".repeat(250)}@example.com`, source: "landing" }));
      assert.equal(email.status, 422);
      const url = await POST(request({ email: "owner@example.com", url: "https://user:pass@example.com", source: "report" }));
      assert.equal(url.status, 422);
      const protocol = await POST(request({ email: "owner@example.com", url: "ftp://example.com/file", source: "report" }));
      assert.equal(protocol.status, 422);
      const large = await POST(request({}, { bytes: 5000 }));
      assert.equal(large.status, 413);
      assert.equal(sends, 0);
    } finally {
      leadNotifyDeps.send = originalSend;
      leadNotifyDeps.consumeRequestRateLimit = originalRate;
      restore("RESEND_API_KEY", previous.RESEND_API_KEY);
      restore("LEAD_NOTIFY_EMAIL", previous.LEAD_NOTIFY_EMAIL);
    }
  });
});
