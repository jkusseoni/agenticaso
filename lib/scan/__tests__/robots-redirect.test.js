import test from "node:test";
import assert from "node:assert/strict";
import { scanStore } from "../scan.js";

function scanWithRobots(requested, finalUrl, { text = "User-agent: *\nAllow: /\n", contentType = "text/plain" } = {}) {
  const fetchFn = async (url) => {
    if (String(url).endsWith("/robots.txt")) {
      return {
        ok: true,
        status: 200,
        text,
        finalUrl,
        headers: { get: (name) => String(name).toLowerCase() === "content-type" ? contentType : null },
      };
    }
    return {
      ok: true,
      status: 200,
      text: "<html><title>Home</title><p>Hello from the homepage.</p></html>",
      finalUrl: url,
      headers: { get: () => "text/html" },
    };
  };
  return scanStore(requested, { fetchFn });
}

function assertAccepted(result) {
  assert.equal(result.evidence.checks.robots.available, true);
  assert.equal(result.evidence.checks.robots.verificationReason, "verified");
  assert.equal(result.issues.some((issue) => issue.id === "robots_unverified"), false);
}

function assertRejected(result, reason) {
  assert.equal(result.evidence.checks.robots.available, false);
  assert.equal(result.evidence.checks.robots.verificationReason, reason);
  assert.deepEqual(result.evidence.checks.robots.blockedBots, []);
  assert.ok(result.issues.some((issue) => issue.id === "robots_unverified"));
}

test("HTTP robots request may stay on HTTP", async () => {
  const result = await scanWithRobots("http://example.com", "http://example.com/robots.txt");
  assertAccepted(result);
});

test("HTTP robots request may upgrade to HTTPS", async () => {
  const result = await scanWithRobots("http://example.com", "https://example.com/robots.txt");
  assertAccepted(result);
});

test("HTTPS robots request may stay on HTTPS", async () => {
  const result = await scanWithRobots("https://example.com", "https://example.com/robots.txt");
  assertAccepted(result);
});

test("HTTPS robots request is rejected when the final response is HTTP", async () => {
  const result = await scanWithRobots("https://example.com", "http://example.com/robots.txt");
  assertRejected(result, "unexpected_redirect");
});

test("robots redirect may drop or add only a www prefix", async () => {
  const dropped = await scanWithRobots("https://www.example.com", "https://example.com/robots.txt");
  const added = await scanWithRobots("http://example.com", "https://www.example.com/robots.txt");
  assertAccepted(dropped);
  assertAccepted(added);
});

test("robots final path must be exactly /robots.txt", async () => {
  const result = await scanWithRobots("https://example.com", "https://example.com/login");
  assertRejected(result, "unexpected_redirect");
});

test("robots final URL must not include a query string", async () => {
  const result = await scanWithRobots("https://example.com", "https://example.com/robots.txt?next=/admin");
  assertRejected(result, "unexpected_redirect");
});

test("robots final URL must use a standard web port", async () => {
  const result = await scanWithRobots("https://example.com", "https://example.com:8443/robots.txt");
  assertRejected(result, "unexpected_redirect");
});

test("robots redirect to another hostname is rejected", async () => {
  const result = await scanWithRobots("https://example.com", "https://evil.example/robots.txt");
  assertRejected(result, "unexpected_redirect");
});

test("HTML masquerading as robots.txt is not treated as crawler policy", async () => {
  const result = await scanWithRobots("https://example.com", "https://example.com/robots.txt", {
    text: "<!doctype html><html><body>Sign in</body></html>",
    contentType: "text/html",
  });
  assertRejected(result, "html_response");
});
