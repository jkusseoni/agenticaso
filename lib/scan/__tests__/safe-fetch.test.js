import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { isPublicIp, safeFetchText } from "../safe-fetch.js";

const publicLookup = async () => [{ address: "8.8.8.8", family: 4 }];
const okShape = (result) => {
  assert.equal(typeof result.ok, "boolean");
  assert.equal(typeof result.status, "number");
  assert.equal(typeof result.text, "string");
  assert.equal(typeof result.headers.get, "function");
  assert.equal(typeof result.finalUrl, "string");
};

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

test("preserves successful public identity responses", async () => {
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({ status: 200, headers: {}, text: "ok" }),
  });
  okShape(result);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.text, "ok");
  assert.equal(result.finalUrl, "https://example.com/");
});

test("decodes a valid gzip body through the injected transport", async () => {
  const body = zlib.gzipSync(Buffer.from("gzip-hello", "utf8"));
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip" },
      body,
    }),
  });
  assert.equal(result.text, "gzip-hello");
  assert.equal(result.ok, true);
});

test("decodes a valid deflate body through the injected transport", async () => {
  const body = zlib.deflateSync(Buffer.from("deflate-hello", "utf8"));
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "Content-Encoding": "DEFLATE" },
      body,
    }),
  });
  assert.equal(result.text, "deflate-hello");
});

test("decodes a valid brotli body through the injected transport", async () => {
  const body = zlib.brotliCompressSync(Buffer.from("br-hello", "utf8"));
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "br" },
      body,
    }),
  });
  assert.equal(result.text, "br-hello");
});

test("rejects identity bodies over the byte limit", async () => {
  const body = Buffer.alloc(2_000_001, 0x61);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({ status: 200, headers: {}, body }),
  }), /too large/i);
});

test("accepts identity bodies at the exact byte limit", async () => {
  const body = Buffer.alloc(2_000_000, 0x61);
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({ status: 200, headers: {}, body }),
  });
  assert.equal(result.text.length, 2_000_000);
});

test("rejects gzip that expands past the decoded byte limit", async () => {
  const body = zlib.gzipSync(Buffer.alloc(64, 0x61));
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 16,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip" },
      body,
    }),
  }), /too large/i);
});

test("rejects HTTPS to HTTP redirect downgrades", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 302,
      headers: { location: "http://example.com/next" },
      text: "",
    }),
  }), /downgrade/i);
});

test("does not decode a gzip redirect body before following Location", async () => {
  let hops = 0;
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async (url) => {
      hops += 1;
      if (url.href === "https://example.com/") {
        return {
          status: 302,
          headers: { location: "https://example.com/final", "content-encoding": "gzip" },
          body: Buffer.from("not-gzip"),
        };
      }
      return { status: 200, headers: {}, text: "final" };
    },
  });
  assert.equal(hops, 2);
  assert.equal(result.text, "final");
});

test("fails closed on invalid gzip instead of returning raw bytes", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip" },
      body: Buffer.from("not-gzip"),
    }),
  }), /could not be decoded/i);
});

test("fails closed on truncated gzip", async () => {
  const full = zlib.gzipSync(Buffer.from("hello", "utf8"));
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip" },
      body: full.subarray(0, 8),
    }),
  }), /could not be decoded/i);
});

test("fails closed on invalid deflate", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body: Buffer.from([0x00, 0x01, 0x02, 0xff]),
    }),
  }), /could not be decoded/i);
});

test("fails closed on truncated zlib-wrapped deflate", async () => {
  const full = zlib.deflateSync(Buffer.from("hello", "utf8"));
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body: full.subarray(0, 4),
    }),
  }), /could not be decoded/i);
});

test("decodes authorized valid raw-DEFLATE through inflateRawSync fallback", async () => {
  const body = zlib.deflateRawSync(Buffer.from("raw-deflate-hello", "utf8"));
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body,
    }),
  });
  assert.equal(result.text, "raw-deflate-hello");
});

test("fails closed on truncated raw-DEFLATE", async () => {
  const full = zlib.deflateRawSync(Buffer.from("hello", "utf8"));
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body: full.subarray(0, 2),
    }),
  }), /could not be decoded/i);
});

test("R5-DEFLATE-EXPANSION rejects zlib-wrapped deflate that exceeds the decoded limit", async () => {
  const payload = Buffer.alloc(64, 0x61);
  const body = zlib.deflateSync(payload);
  assert.ok(body.length <= 32, "fixture must stay under the raw limit");
  assert.ok(payload.length > 32, "decoded length must exceed the decoded limit");
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 32,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body,
    }),
  }), /Response body too large/);
});

test("accepts zlib-wrapped deflate at the exact decoded byte limit", async () => {
  const payload = Buffer.alloc(32, 0x61);
  const body = zlib.deflateSync(payload);
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 32,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body,
    }),
  });
  assert.equal(result.text.length, 32);
});

test("rejects zlib-wrapped deflate one decoded byte above the permitted limit", async () => {
  const payload = Buffer.alloc(33, 0x61);
  const body = zlib.deflateSync(payload);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 32,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body,
    }),
  }), /Response body too large/);
});

test("R5-DEFLATE-NO-ALTERNATE-ON-OVERFLOW does not invoke inflateRawSync after ERR_BUFFER_TOO_LARGE", async (t) => {
  const body = zlib.deflateSync(Buffer.from("deflate-hello", "utf8"));
  let inflateCalls = 0;
  let rawCalls = 0;
  const nativeInflateRawSync = zlib.inflateRawSync;
  t.mock.method(zlib, "inflateSync", () => {
    inflateCalls += 1;
    const error = new Error("native size overflow");
    error.code = "ERR_BUFFER_TOO_LARGE";
    throw error;
  });
  t.mock.method(zlib, "inflateRawSync", (...args) => {
    rawCalls += 1;
    return nativeInflateRawSync.apply(zlib, args);
  });
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "deflate" },
      body,
    }),
  }), /Response body too large/);
  assert.equal(inflateCalls, 1);
  assert.equal(rawCalls, 0);
});

test("fails closed on invalid brotli", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "br" },
      body: Buffer.from("not-br"),
    }),
  }), /could not be decoded/i);
});

test("rejects unsupported declared content encodings", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "zstd" },
      body: Buffer.from("hello"),
    }),
  }), /unsupported content encoding/i);
});

test("rejects stacked content encodings", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip, br" },
      body: zlib.gzipSync(Buffer.from("hello")),
    }),
  }), /unsupported content encoding/i);
});

test("advertises default Accept-Encoding unless the caller set one", async () => {
  let seen;
  await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async (_url, _record, opts) => {
      seen = opts.headers;
      return { status: 200, headers: {}, text: "ok" };
    },
  });
  assert.equal(seen["Accept-Encoding"], "gzip, deflate, br");

  await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    headers: { "accept-encoding": "identity" },
    requestFn: async (_url, _record, opts) => {
      seen = opts.headers;
      return { status: 200, headers: {}, text: "ok" };
    },
  });
  assert.equal(seen["accept-encoding"], "identity");
  assert.equal(seen["Accept-Encoding"], undefined);
});

test("does not re-decode injected text mocks", async () => {
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip" },
      text: "already-text",
    }),
  });
  assert.equal(result.text, "already-text");
});

test("enforces byte limits on injected text mocks", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 4,
    requestFn: async () => ({ status: 200, headers: {}, text: "abcde" }),
  }), /too large/i);
});

test("decodes a valid x-gzip body through the injected transport", async () => {
  const body = zlib.gzipSync(Buffer.from("xgzip-hello", "utf8"));
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "x-gzip" },
      body,
    }),
  });
  okShape(result);
  assert.equal(result.text, "xgzip-hello");
});

test("fails closed on invalid x-gzip instead of returning raw bytes", async () => {
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "x-gzip" },
      body: Buffer.from("not-gzip"),
    }),
  }), /could not be decoded/i);
});

test("fails closed on truncated x-gzip", async () => {
  const full = zlib.gzipSync(Buffer.from("hello", "utf8"));
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "x-gzip" },
      body: full.subarray(0, 8),
    }),
  }), /could not be decoded/i);
});

test("rejects x-gzip that expands past the decoded byte limit", async () => {
  const body = zlib.gzipSync(Buffer.alloc(64, 0x61));
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 16,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "x-gzip" },
      body,
    }),
  }), /too large/i);
});

test("accepts x-gzip bodies at the exact decoded byte limit", async () => {
  const payload = Buffer.alloc(32, 0x61);
  const body = zlib.gzipSync(payload);
  const result = await safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    maxBytes: 32,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "x-gzip" },
      body,
    }),
  });
  assert.equal(result.text.length, 32);
});

const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;

function timerStackSites(stack) {
  const text = String(stack || "");
  return {
    requestOnce: /\bat requestOnce\b/.test(text),
    withDeadline: /\bat withDeadline\b/.test(text),
    withWatchdog: /\bat withWatchdog\b/.test(text),
    finish: /\bat finish\b/.test(text),
  };
}

function installTimerProbe(t) {
  const records = [];
  t.mock.method(globalThis, "setTimeout", function instrumentedSetTimeout(fn, ms, ...rest) {
    const rec = {
      id: null,
      ms,
      createStack: new Error("timer-create").stack,
      cancelled: false,
      fired: false,
      cancelStack: null,
    };
    const wrapped = function instrumentedTimerFire(...args) {
      rec.fired = true;
      return fn.apply(this, args);
    };
    rec.id = nativeSetTimeout(wrapped, ms, ...rest);
    records.push(rec);
    return rec.id;
  });
  t.mock.method(globalThis, "clearTimeout", function instrumentedClearTimeout(id) {
    const rec = records.find((item) => item.id === id);
    if (rec && !rec.cancelled) {
      rec.cancelled = true;
      rec.cancelStack = new Error("timer-cancel").stack;
    }
    return nativeClearTimeout(id);
  });
  const requestOnceTimers = () => records.filter((rec) => {
    const sites = timerStackSites(rec.createStack);
    return sites.requestOnce && !sites.withDeadline && !sites.withWatchdog;
  });
  const withDeadlineTimers = () => records.filter((rec) => {
    const sites = timerStackSites(rec.createStack);
    return sites.withDeadline && !sites.requestOnce;
  });
  return { records, requestOnceTimers, withDeadlineTimers };
}

function observeOutcome(promise) {
  const state = { status: "pending", value: undefined, error: undefined };
  const owned = Promise.resolve(promise).then(
    (value) => {
      state.status = "fulfilled";
      state.value = value;
      return value;
    },
    (error) => {
      state.status = "rejected";
      state.error = error;
    }
  );
  return { state, owned };
}

function ownRejects(pending, matcher) {
  const original = observeOutcome(pending);
  const rejected = assert.rejects(pending, matcher);
  const derived = observeOutcome(rejected);
  return { rejected, original, derived };
}

function withWatchdog(promise, label, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = nativeSetTimeout(() => {
      reject(new Error(`test watchdog: ${label}`));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        nativeClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        nativeClearTimeout(timer);
        reject(error);
      }
    );
  });
}

function waitForHop(hops, index = 0) {
  return withWatchdog(new Promise((resolve) => {
    const poll = () => {
      if (hops[index]) resolve(hops[index]);
      else queueMicrotask(poll);
    };
    poll();
  }), `hop[${index}] constructed`);
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function installTransportMock(t, script) {
  const log = [];
  const hops = [];
  let call = 0;
  const requestImpl = (opts, callback) => {
    const index = call;
    call += 1;
    const step = script[index];
    if (!step) {
      throw new Error(`unexpected transport.request call ${index}`);
    }
    log.push({ type: "request", index, hostname: opts.hostname, path: opts.path });

    const req = new EventEmitter();
    req.destroyed = Boolean(step.reqDestroyed);
    req.closed = Boolean(step.reqClosed);
    const res = new EventEmitter();
    res.statusCode = step.status;
    res.headers = step.headers || {};
    res.complete = false;
    res.destroyed = Boolean(step.resDestroyed);
    res.closed = Boolean(step.resClosed);

    let resolveDestroyed;
    const whenDestroyed = new Promise((resolve) => {
      resolveDestroyed = resolve;
    });
    const noteDestroy = () => {
      if (req.destroyed && res.destroyed) resolveDestroyed();
    };

    const closeReq = () => {
      if (req.closed) return;
      req.closed = true;
      log.push({ type: "req.close", index });
      req.emit("close");
    };
    const closeRes = () => {
      if (res.closed) return;
      res.closed = true;
      log.push({ type: "res.close", index });
      res.emit("close");
    };

    req.setTimeout = () => req;
    req.destroy = (err) => {
      log.push({ type: "req.destroy", index });
      req.destroyed = true;
      noteDestroy();
      if (step.emitErrorOnDestroySync) {
        req.emit("error", err || new Error("aborted"));
      } else if (step.emitErrorOnDestroy) {
        queueMicrotask(() => req.emit("error", err || new Error("aborted")));
      }
      if (!step.holdClose) queueMicrotask(closeReq);
    };
    res.resume = () => {
      log.push({ type: "res.resume", index });
    };
    res.destroy = () => {
      log.push({ type: "res.destroy", index });
      res.destroyed = true;
      noteDestroy();
      if (!step.holdClose) queueMicrotask(closeRes);
    };
    req.end = () => {
      log.push({ type: "req.end", index });
      queueMicrotask(() => callback(res));
      if (step.terminalBody) {
        queueMicrotask(() => {
          if (res.destroyed) return;
          res.emit("data", Buffer.from(step.terminalBody));
          res.complete = true;
          res.emit("end");
        });
      }
    };
    hops[index] = { req, res, closeReq, closeRes, whenDestroyed };
    if (req.destroyed && res.destroyed) resolveDestroyed();
    return req;
  };

  t.mock.method(https, "request", requestImpl);
  t.mock.method(http, "request", requestImpl);
  return { log, hops, requestCount: () => call };
}

test("terminates a production redirect response instead of resume-drain", async (t) => {
  const { log, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" } },
    { status: 200, headers: {}, terminalBody: "final" },
  ]);
  const result = await safeFetchText("https://example.com/", { lookupFn: publicLookup });
  assert.equal(result.text, "final");
  assert.equal(requestCount(), 2);
  const firstDestroy = log.findIndex((e) => e.type === "res.destroy" && e.index === 0);
  const firstResume = log.findIndex((e) => e.type === "res.resume" && e.index === 0);
  const secondRequest = log.findIndex((e) => e.type === "request" && e.index === 1);
  assert.ok(firstDestroy >= 0);
  assert.equal(firstResume, -1);
  assert.ok(secondRequest > firstDestroy);
});

test("does not start the next hop before the previous redirect is destroyed", async (t) => {
  const { log } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" } },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  await safeFetchText("https://example.com/", { lookupFn: publicLookup });
  const order = log.map((e) => `${e.index}:${e.type}`);
  const destroyAt = order.indexOf("0:res.destroy");
  const nextAt = order.indexOf("1:request");
  assert.ok(destroyAt >= 0 && nextAt > destroyAt);
});

test("destroys an otherwise endless mocked redirect body", async (t) => {
  const { log } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" } },
    { status: 200, headers: {}, terminalBody: "done" },
  ]);
  await safeFetchText("https://example.com/", { lookupFn: publicLookup });
  assert.ok(log.some((e) => e.type === "res.destroy" && e.index === 0));
  assert.equal(log.some((e) => e.type === "res.resume" && e.index === 0), false);
});

test("destroys the previous response when a redirect target is private", async (t) => {
  const { log, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://127.0.0.1/secret" } },
  ]);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: async (hostname) => {
      if (hostname === "127.0.0.1") return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "8.8.8.8", family: 4 }];
    },
  }), /private|reserved/i);
  assert.equal(requestCount(), 1);
  assert.ok(log.some((e) => e.type === "res.destroy" && e.index === 0));
});

test("R3 expected error-free intentional destroy still follows after both closes", async (t) => {
  const { log, hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "final" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  assert.equal(requestCount(), 1);
  hops[0].closeRes();
  hops[0].closeReq();
  const result = await pending;
  assert.equal(result.text, "final");
  assert.equal(requestCount(), 2);
  assert.ok(log.some((e) => e.type === "res.destroy"));
});

test("shared deadline remaining is passed into the next hop request timeout", async (t) => {
  let firstTimeout;
  let secondTimeout;
  let n = 0;
  const requestImpl = (opts, callback) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.setTimeout = (ms) => {
      if (n === 0) firstTimeout = ms;
      else secondTimeout = ms;
      return req;
    };
    const res = new EventEmitter();
    res.headers = n === 0 ? { location: "https://example.com/final" } : {};
    res.statusCode = n === 0 ? 302 : 200;
    res.complete = n !== 0;
    res.destroy = () => {
      queueMicrotask(() => res.emit("close"));
    };
    req.destroy = () => {
      queueMicrotask(() => req.emit("close"));
    };
    req.end = () => {
      const idx = n;
      n += 1;
      queueMicrotask(() => {
        callback(res);
        if (idx !== 0) {
          queueMicrotask(() => {
            res.emit("data", Buffer.from("ok"));
            res.emit("end");
          });
        }
      });
    };
    return req;
  };
  t.mock.method(https, "request", requestImpl);
  t.mock.method(http, "request", requestImpl);
  await safeFetchText("https://example.com/", { lookupFn: publicLookup, timeoutMs: 5000 });
  assert.equal(typeof firstTimeout, "number");
  assert.equal(typeof secondTimeout, "number");
  assert.ok(secondTimeout <= firstTimeout);
  assert.ok(secondTimeout <= 5000);
});

test("genuine transport failure is not converted into a successful redirect", async (t) => {
  const impl = () => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => req.emit("error", new Error("ECONNRESET")));
    };
    return req;
  };
  t.mock.method(https, "request", impl);
  t.mock.method(http, "request", impl);
  await assert.rejects(safeFetchText("https://example.com/", { lookupFn: publicLookup }), /ECONNRESET/);
});

test("terminal identity responses still buffer through the production request path", async (t) => {
  installTransportMock(t, [{ status: 200, headers: {}, terminalBody: "plain" }]);
  const result = await safeFetchText("https://example.com/", { lookupFn: publicLookup });
  assert.equal(result.text, "plain");
  assert.equal(result.ok, true);
});

test("3xx without Location remains a terminal buffered response", async (t) => {
  installTransportMock(t, [{ status: 304, headers: {}, terminalBody: "not-modified" }]);
  const result = await safeFetchText("https://example.com/", { lookupFn: publicLookup });
  assert.equal(result.status, 304);
  assert.equal(result.text, "not-modified");
});

test("R2-LIFE-01 destroyed-but-not-closed does not complete the close gate", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true, resDestroyed: true },
    { status: 200, headers: {}, terminalBody: "final" },
  ]);
  let settled = false;
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup }).then((result) => {
    settled = true;
    return result;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  assert.equal(requestCount(), 1);
  assert.equal(settled, false);
  assert.equal(hops[0].res.destroyed, true);
  assert.equal(hops[0].res.closed, false);
  hops[0].closeRes();
  hops[0].closeReq();
  const result = await pending;
  assert.equal(settled, true);
  assert.equal(result.text, "final");
  assert.equal(requestCount(), 2);
});

test("R2-LIFE-02 response close first does not start the next hop", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  let settled = false;
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup }).then((result) => {
    settled = true;
    return result;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].closeRes();
  await observeAsyncContinuations();
  assert.equal(requestCount(), 1);
  assert.equal(settled, false);
  hops[0].closeReq();
  const result = await pending;
  assert.equal(result.text, "ok");
  assert.equal(requestCount(), 2);
});

test("R2-LIFE-03 request close first does not start the next hop", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  let settled = false;
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup }).then((result) => {
    settled = true;
    return result;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].closeReq();
  await observeAsyncContinuations();
  assert.equal(requestCount(), 1);
  assert.equal(settled, false);
  hops[0].closeRes();
  await pending;
  assert.equal(requestCount(), 2);
});

test("R2-LIFE-04 one close leaves the redirect pending", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  let settled = false;
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup }).then((result) => {
    settled = true;
    return result;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].closeRes();
  await observeAsyncContinuations();
  assert.equal(settled, false);
  assert.equal(requestCount(), 1);
  hops[0].closeReq();
  await pending;
});

test("R2-LIFE-05 both closes allow a single next hop without resume", async (t) => {
  const { log, hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].closeRes();
  hops[0].closeReq();
  await pending;
  assert.equal(requestCount(), 2);
  assert.equal(log.filter((e) => e.type === "request").length, 2);
  assert.equal(log.some((e) => e.type === "res.resume"), false);
  assert.ok(log.some((e) => e.type === "res.destroy"));
});

test("R2-LIFE-06 deadline during pending cleanup rejects without a next hop", async (t) => {
  const { requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
  ]);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    timeoutMs: 40,
  }), /timed out/i);
  assert.equal(requestCount(), 1);
});

test("R2-LIFE-07 late close and error after timeout do not start a next hop", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
  ]);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    timeoutMs: 40,
  }), /timed out/i);
  hops[0].closeRes();
  hops[0].closeReq();
  hops[0].req.emit("error", new Error("late"));
  await flushMicrotasks();
  assert.equal(requestCount(), 1);
});

test("R2-LIFE-08 genuine failure before redirect is rejected", async (t) => {
  const impl = () => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => req.emit("error", new Error("ECONNRESET")));
    };
    return req;
  };
  t.mock.method(https, "request", impl);
  t.mock.method(http, "request", impl);
  await assert.rejects(safeFetchText("https://example.com/", { lookupFn: publicLookup }), /ECONNRESET/);
});

test("R2-LIFE-08 missing close without a disqualifying error is bounded by the deadline", async (t) => {
  const { requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
  ]);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    timeoutMs: 40,
  }), /timed out/i);
  assert.equal(requestCount(), 1);
});

test("R2-LIFE-09 already-closed response satisfies only that close gate", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true, resClosed: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  let settled = false;
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup }).then((result) => {
    settled = true;
    return result;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  assert.equal(settled, false);
  assert.equal(requestCount(), 1);
  hops[0].closeReq();
  await pending;
  assert.equal(requestCount(), 2);
});

test("R2-LIFE-10 duplicate closes settle once", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].closeRes();
  hops[0].closeRes();
  hops[0].closeReq();
  hops[0].closeReq();
  await pending;
  assert.equal(requestCount(), 2);
});

test("R2-LIFE-11 error-free destroy with delayed closes continues once", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  let settled = false;
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup }).then((result) => {
    settled = true;
    return result;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  assert.equal(settled, false);
  hops[0].closeRes();
  hops[0].closeReq();
  const result = await pending;
  assert.equal(result.text, "ok");
  assert.equal(requestCount(), 2);
});

test("R2-LIFE-12 deadline remains in force until cleanup or timeout", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
  ]);
  await assert.rejects(safeFetchText("https://example.com/", {
    lookupFn: publicLookup,
    timeoutMs: 40,
  }), /timed out/i);
  hops[0].closeRes();
  hops[0].closeReq();
  await flushMicrotasks();
  assert.equal(requestCount(), 1);
});

async function unexpectedCleanupCase(t, emit) {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  const { rejected, original, derived } = ownRejects(pending, (err) => {
    assert.match(String(err && err.message), emit.pattern);
    assert.equal(/timed out/i.test(String(err && err.message)), false);
    return true;
  });
  try {
    const hop = await waitForHop(hops, 0);
    await withWatchdog(hop.whenDestroyed, "destroy initiation");
    assert.equal(requestCount(), 1);
    assert.equal(hop.req.destroyed, true);
    assert.equal(hop.res.destroyed, true);
    assert.equal(hop.req.closed, false);
    assert.equal(hop.res.closed, false);
    if (emit.before) emit.before(hop);
    emit.fire(hop);
    await rejected;
    hop.closeRes();
    hop.closeReq();
    hop.closeRes();
    hop.closeReq();
    await observeAsyncContinuations();
    assert.equal(requestCount(), 1);
  } catch (error) {
    const hop = hops[0];
    if (hop) {
      try { hop.req.emit("error", new Error("test-cleanup-disqualify")); } catch { /* listener may be absent */ }
      hop.closeRes();
      hop.closeReq();
    }
    await original.owned;
    await derived.owned;
    throw error;
  }
}

async function observeAsyncContinuations() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test("R3-REQ-A unexpected request error with neither close complete rejects and remaining closes cannot succeed", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /unexpected-req/i,
    fire: (hop) => hop.req.emit("error", new Error("unexpected-req")),
  });
});

test("R3-REQ-B unexpected request error after request close still rejects", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /unexpected-req-after-req-close/i,
    before: (hop) => hop.closeReq(),
    fire: (hop) => hop.req.emit("error", new Error("unexpected-req-after-req-close")),
  });
});

test("R3-REQ-C unexpected request error after response close still rejects", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /unexpected-req-after-res-close/i,
    before: (hop) => hop.closeRes(),
    fire: (hop) => hop.req.emit("error", new Error("unexpected-req-after-res-close")),
  });
});

test("R3-RES-A unexpected response error with neither close complete rejects and remaining closes cannot succeed", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /unexpected-res/i,
    fire: (hop) => hop.res.emit("error", new Error("unexpected-res")),
  });
});

test("R3-RES-B unexpected response error after response close still rejects", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /unexpected-res-after-res-close/i,
    before: (hop) => hop.closeRes(),
    fire: (hop) => hop.res.emit("error", new Error("unexpected-res-after-res-close")),
  });
});

test("R3-RES-C unexpected response error after request close still rejects", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /unexpected-res-after-req-close/i,
    before: (hop) => hop.closeReq(),
    fire: (hop) => hop.res.emit("error", new Error("unexpected-res-after-req-close")),
  });
});

test("R3-AMB-01 ambiguous ECONNRESET during pending cleanup rejects", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /ECONNRESET/,
    fire: (hop) => hop.req.emit("error", new Error("ECONNRESET")),
  });
});

test("R3-AMB-02 abort-like message without owned provenance rejects", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /aborted/,
    fire: (hop) => hop.req.emit("error", new Error("aborted")),
  });
});

test("R3-AMB-03 common transport code during cleanup is not blanket-suppressed", async (t) => {
  const injected = new Error("socket hang up");
  injected.code = "ECONNRESET";
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  const { rejected, original, derived } = ownRejects(pending, (err) => {
    assert.equal(err, injected);
    assert.equal(err && err.code, "ECONNRESET");
    assert.equal(err && err.message, "socket hang up");
    assert.equal(/timed out/i.test(String(err && err.message)), false);
    return true;
  });
  try {
    const hop = await waitForHop(hops, 0);
    await withWatchdog(hop.whenDestroyed, "destroy initiation");
    assert.equal(requestCount(), 1);
    assert.equal(hop.req.destroyed, true);
    assert.equal(hop.res.destroyed, true);
    assert.equal(hop.req.closed, false);
    assert.equal(hop.res.closed, false);
    hop.res.emit("error", injected);
    await rejected;
    hop.closeRes();
    hop.closeReq();
    hop.closeRes();
    hop.closeReq();
    await observeAsyncContinuations();
    assert.equal(requestCount(), 1);
  } catch (error) {
    const hop = hops[0];
    if (hop) {
      try { hop.req.emit("error", new Error("test-cleanup-disqualify")); } catch { /* listener may be absent */ }
      hop.closeRes();
      hop.closeReq();
    }
    await original.owned;
    await derived.owned;
    throw error;
  }
});

test("R3-TERM-01 emitErrorOnDestroy is treated as unexpected and remaining closes cannot succeed", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true, emitErrorOnDestroy: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  const { rejected } = ownRejects(pending, /aborted/);
  await rejected;
  hops[0].closeRes();
  hops[0].closeReq();
  await flushMicrotasks();
  assert.equal(requestCount(), 1);
});

test("R3-TERM-02 synchronous destroy error disqualifies before close completion", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true, emitErrorOnDestroySync: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  const { rejected } = ownRejects(pending, /aborted/);
  await rejected;
  hops[0].closeRes();
  hops[0].closeReq();
  await flushMicrotasks();
  assert.equal(requestCount(), 1);
});

test("R3-LATE-01 late errors after successful both-close settlement do not start another hop", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].closeRes();
  hops[0].closeReq();
  await pending;
  hops[0].req.emit("error", new Error("late-req"));
  hops[0].res.emit("error", new Error("late-res"));
  await observeAsyncContinuations();
  assert.equal(requestCount(), 2);
});

test("R3-DUP-01 extra error after unexpected rejection does not continue", async (t) => {
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup });
  const { rejected } = ownRejects(pending, /first-error/);
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  hops[0].req.emit("error", new Error("first-error"));
  hops[0].res.emit("error", new Error("second-error"));
  await rejected;
  hops[0].closeRes();
  hops[0].closeReq();
  await observeAsyncContinuations();
  assert.equal(requestCount(), 1);
});

test("R3-DEADLINE-A unexpected error before deadline is not converted into timeout", async (t) => {
  await unexpectedCleanupCase(t, {
    pattern: /early-error/,
    fire: (hop) => hop.req.emit("error", new Error("early-error")),
  });
});

test("R5-TIMER-SUCCESS exact requestOnce deadline timer cancelled on redirect success (maps R4-TIMER-01)", async (t) => {
  const probe = installTimerProbe(t);
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup, timeoutMs: 5000 });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  const pendingOwned = probe.requestOnceTimers().filter((rec) => !rec.fired && !rec.cancelled);
  assert.equal(pendingOwned.length, 1);
  hops[0].closeRes();
  hops[0].closeReq();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.text, "ok");
  assert.equal(requestCount(), 2);
  const owned = probe.requestOnceTimers();
  assert.equal(owned.length, 2);
  const deadlineHandles = new Set(probe.withDeadlineTimers().map((rec) => rec.id));
  for (const rec of owned) {
    assert.equal(rec.fired, false);
    assert.equal(rec.cancelled, true);
    assert.equal(deadlineHandles.has(rec.id), false);
    const cancel = timerStackSites(rec.cancelStack);
    assert.equal(cancel.withWatchdog, false);
    assert.equal(cancel.withDeadline, false);
    assert.ok(cancel.finish || cancel.requestOnce);
  }
  assert.equal(pendingOwned[0].cancelled, true);
});

test("R5-TIMER-REJECT exact requestOnce deadline timer cancelled on genuine request error", async (t) => {
  const probe = installTimerProbe(t);
  const { hops, requestCount } = installTransportMock(t, [
    { status: 302, headers: { location: "https://example.com/final" }, holdClose: true },
    { status: 200, headers: {}, terminalBody: "ok" },
  ]);
  const pending = safeFetchText("https://example.com/", { lookupFn: publicLookup, timeoutMs: 5000 });
  const { rejected } = ownRejects(pending, (err) => {
    assert.match(String(err && err.message), /unexpected-req-timer/);
    assert.equal(/timed out/i.test(String(err && err.message)), false);
    return true;
  });
  await waitForHop(hops, 0);
  await withWatchdog(hops[0].whenDestroyed, "destroy initiation");
  const pendingOwned = probe.requestOnceTimers().filter((rec) => !rec.fired && !rec.cancelled);
  assert.equal(pendingOwned.length, 1);
  hops[0].req.emit("error", new Error("unexpected-req-timer"));
  await rejected;
  assert.equal(pendingOwned[0].fired, false);
  assert.equal(pendingOwned[0].cancelled, true);
  const cancel = timerStackSites(pendingOwned[0].cancelStack);
  assert.equal(cancel.withWatchdog, false);
  assert.equal(cancel.withDeadline, false);
  assert.ok(cancel.finish || cancel.requestOnce);
  hops[0].closeRes();
  hops[0].closeReq();
  await observeAsyncContinuations();
  assert.equal(requestCount(), 1);
});

test("R5-PROMISE-01 derived assertion remains owned after preliminary helper failure", async () => {
  let rejectPending;
  const pending = new Promise((_, reject) => {
    rejectPending = reject;
  });
  const { original, derived } = ownRejects(pending, /expected-error/);
  const primary = new Error("barrier-failed");
  rejectPending(new Error("later-timeout"));
  await original.owned;
  await derived.owned;
  assert.equal(original.state.status, "rejected");
  assert.equal(derived.state.status, "rejected");
  assert.match(String(original.state.error && original.state.error.message), /later-timeout/);
  assert.ok(derived.state.error);
  assert.match(String(primary.message), /barrier-failed/);
});
