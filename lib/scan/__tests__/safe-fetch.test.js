import test from "node:test";
import assert from "node:assert/strict";
import { isPublicIp, safeFetchText } from "../safe-fetch.js";

test("rejects private and reserved IP destinations", () => {
  for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "::1", "fc00::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  assert.equal(isPublicIp("8.8.8.8"), true);
});

test("blocks private resolved IPs without requesting", async () => {
  let requested = false;
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
    requestFn: async () => { requested = true; return { status: 200, headers: {}, text: "ok" }; },
  }), /private|reserved/i);
  assert.equal(requested, false);
});

test("blocks redirects to private hosts and nonstandard ports", async () => {
  const lookupFn = async () => [{ address: "8.8.8.8", family: 4 }];
  const requestFn = async () => ({ status: 302, headers: { location: "https://127.0.0.1/admin" }, text: "" });
  await assert.rejects(safeFetchText("https://example.com", { lookupFn, requestFn }), /private|reserved/i);
  await assert.rejects(safeFetchText("https://example.com", {
    lookupFn, requestFn: async () => ({ status: 302, headers: { location: "https://example.com:8443/internal" }, text: "" }),
  }), /standard web ports/i);
});

test("rejects credentials and non-http schemes", async () => {
  for (const url of ["file:///etc/passwd", "http://user:pass@example.com/", "http://example.com:3000/"]) {
    await assert.rejects(safeFetchText(url), /allowed|credentials|standard/i);
  }
});

test("pins request to validated public DNS answer", async () => {
  let seen;
  const result = await safeFetchText("https://example.com/", {
    lookupFn: async () => [{ address: "8.8.8.8", family: 4 }],
    requestFn: async (url, record) => { seen = { url: url.href, record }; return { status: 200, headers: {}, text: "ok" }; },
  });
  assert.equal(seen.record.address, "8.8.8.8");
  assert.equal(result.ok, true);
});

test("rejects IPv6 tunnel addresses that can embed nonpublic IPv4 targets", () => {
  for (const ip of ["2002:0a00:0001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
});

test("rejects 3fff::1 outside the safe global-unicast ranges", () => {
  assert.equal(isPublicIp("3fff::1"), false);
});

test("rejects 4000::1 outside Global Unicast 2000::/3", () => {
  assert.equal(isPublicIp("4000::1"), false);
});

test("rejects 5f00::1", () => {
  assert.equal(isPublicIp("5f00::1"), false);
});

test("rejects documentation address 2001:db8::1", () => {
  assert.equal(isPublicIp("2001:db8::1"), false);
});

test("accepts public IPv6 2001:4860:4860::8888", () => {
  assert.equal(isPublicIp("2001:4860:4860::8888"), true);
});

test("accepts a public IPv4 address", () => {
  assert.equal(isPublicIp("8.8.8.8"), true);
});

test("rejects IPv4-mapped IPv6", () => {
  assert.equal(isPublicIp("::ffff:8.8.8.8"), false);
  assert.equal(isPublicIp("::ffff:127.0.0.1"), false);
});

test("rejects mixed DNS answers that include one private address", async () => {
  let requested = false;
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ],
    requestFn: async () => { requested = true; return { status: 200, headers: {}, text: "ok" }; },
  }), /private|reserved/i);
  assert.equal(requested, false);
});

test("enforces the shared DNS deadline", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    timeoutMs: 40,
    lookupFn: () => new Promise(() => {}),
    requestFn: async () => { throw new Error("should not request"); },
  }), /timed out/i);
});

test("enforces the shared request deadline", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    timeoutMs: 40,
    lookupFn: async () => [{ address: "8.8.8.8", family: 4 }],
    requestFn: () => new Promise(() => {}),
  }), /timed out/i);
});

test("rejects a redirect to a private destination", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: async (hostname) => {
      if (hostname === "127.0.0.1") return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "8.8.8.8", family: 4 }];
    },
    requestFn: async () => ({ status: 302, headers: { location: "https://127.0.0.1/secret" }, text: "" }),
  }), /private|reserved/i);
});

test("scanner requests use the selected address on a fresh connection", async (t) => {
  const { default: https } = await import("node:https");
  const { EventEmitter } = await import("node:events");
  const requests = [];
  t.mock.method(https, "request", (options, respond) => {
    requests.push(options);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => {
      const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, complete: true });
      respond(res);
      res.emit("data", Buffer.from("ok"));
      res.emit("end");
    };
    return req;
  });
  await safeFetchText("https://example.com/", {
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].agent, false);
  const records = await new Promise((resolve, reject) =>
    requests[0].lookup("example.com", { all: true }, (err, data) => err ? reject(err) : resolve(data)));
  assert.deepEqual(records, [{ address: "93.184.216.34", family: 4 }]);
});
