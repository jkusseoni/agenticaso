import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { decodeHttpBody, isPublicIp, parsePublicHttpUrl, safeFetchText } from "../safe-fetch.js";

const publicLookup = async () => [{ address: "8.8.8.8", family: 4 }];

test("rejects private, loopback, link-local, and documentation addresses", () => {
  for (const ip of [
    "0.0.0.0",
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "2002:0a00:0001::1",
    "2001:db8::1",
    "3fff::1",
    "5f00::1",
    "4000::1",
  ]) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  assert.equal(isPublicIp("8.8.8.8"), true);
  assert.equal(isPublicIp("1.1.1.1"), true);
  assert.equal(isPublicIp("2001:4860:4860::8888"), true);
});

test("blocks literal private targets, including obfuscated forms, before any request", async () => {
  const urls = [
    "http://127.0.0.1/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://0x7f.1/",
    "http://127.1/",
    "http://0177.0.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.1.2.3/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://example.com:8443/",
    "http://user:pass@example.com/",
    "file:///etc/passwd",
  ];
  for (const url of urls) {
    let requested = false;
    await assert.rejects(
      safeFetchText(url, {
        lookupFn: publicLookup,
        requestFn: async () => {
          requested = true;
          return { status: 200, headers: {}, text: "ok" };
        },
      }),
      /allowed|credentials|private|reserved|standard/i
    );
    assert.equal(requested, false, url);
  }
});

test("blocks DNS answers that include any private address and does not connect", async () => {
  let requested = false;
  await assert.rejects(
    safeFetchText("https://rebind.example/", {
      lookupFn: async () => [
        { address: "8.8.8.8", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      requestFn: async () => {
        requested = true;
        return { status: 200, headers: {}, text: "ok" };
      },
    }),
    /private|reserved/i
  );
  assert.equal(requested, false);
});

test("re-checks every redirect hop, including obfuscated private targets", async () => {
  const seen = [];
  let requests = 0;
  await assert.rejects(
    safeFetchText("https://example.com/start", {
      lookupFn: async (hostname) => {
        seen.push(hostname);
        return [{ address: "8.8.8.8", family: 4 }];
      },
      requestFn: async () => {
        requests += 1;
        return { status: 302, headers: { location: "https://2130706433/secret" }, text: "" };
      },
    }),
    /private|reserved/i
  );
  assert.equal(requests, 1);
  assert.deepEqual(seen, ["example.com"]);
});

test("blocks a redirect onto a non-standard port and an HTTPS downgrade", async () => {
  const lookupFn = publicLookup;
  await assert.rejects(
    safeFetchText("https://example.com/", {
      lookupFn,
      requestFn: async () => ({ status: 302, headers: { location: "https://example.com:8443/internal" }, text: "" }),
    }),
    /standard web ports/i
  );
  await assert.rejects(
    safeFetchText("https://example.com/", {
      lookupFn,
      requestFn: async () => ({ status: 301, headers: { location: "http://example.com/" }, text: "" }),
    }),
    /downgrade/i
  );
});

test("pins the connection to the validated public address", async () => {
  let seen;
  const result = await safeFetchText("https://example.com/path", {
    lookupFn: async () => [{ address: "8.8.8.8", family: 4 }],
    requestFn: async (url, record) => {
      seen = { href: url.href, address: record.address };
      return { status: 200, headers: { "content-type": "text/plain" }, text: "ok" };
    },
  });
  assert.equal(seen.address, "8.8.8.8");
  assert.equal(seen.href, "https://example.com/path");
  assert.equal(result.ok, true);
  assert.equal(result.text, "ok");
});

test("caps the response body", async () => {
  await assert.rejects(
    safeFetchText("https://example.com/", {
      maxBytes: 10,
      lookupFn: publicLookup,
      requestFn: async () => ({ status: 200, headers: {}, text: "0123456789ABC" }),
    }),
    /too large/i
  );
});

test("decodes gzip and brotli bodies", () => {
  const xml = `<?xml version="1.0"?><urlset><url><loc>https://shop.example/products/a</loc></url></urlset>`;
  const gzip = decodeHttpBody(zlib.gzipSync(xml), { "content-encoding": "gzip" });
  const brotli = decodeHttpBody(zlib.brotliCompressSync(xml), { "content-encoding": "br" });
  assert.match(gzip, /<urlset/);
  assert.match(brotli, /<loc>/);
});

test("safeFetchText returns decoded gzip text", async () => {
  const xml = `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://shop.example/sitemap_index.xml</loc></sitemap></sitemapindex>`;
  const result = await safeFetchText("https://shop.example/sitemap.xml", {
    lookupFn: publicLookup,
    requestFn: async () => ({
      status: 200,
      headers: { "content-encoding": "gzip", "content-type": "application/xml" },
      body: zlib.gzipSync(xml),
    }),
  });
  assert.equal(result.ok, true);
  assert.match(result.text, /<sitemapindex/);
  assert.equal(result.headers.get("content-type"), "application/xml");
});

test("enforces the shared deadline on DNS and on the request", async () => {
  await assert.rejects(
    safeFetchText("https://example.com/", {
      timeoutMs: 30,
      lookupFn: () => new Promise(() => {}),
      requestFn: async () => {
        throw new Error("should not request");
      },
    }),
    /timed out/i
  );
  await assert.rejects(
    safeFetchText("https://example.com/", {
      timeoutMs: 30,
      lookupFn: publicLookup,
      requestFn: () => new Promise(() => {}),
    }),
    /timed out/i
  );
});

test("parsePublicHttpUrl rejects private and non-web targets", () => {
  assert.equal(parsePublicHttpUrl("http://127.0.0.1"), null);
  assert.equal(parsePublicHttpUrl("http://169.254.169.254"), null);
  assert.equal(parsePublicHttpUrl("http://localhost/admin"), null);
  assert.equal(parsePublicHttpUrl("https://example.com:8443/a"), null);
  assert.equal(parsePublicHttpUrl("http://user:pw@example.com/"), null);
  assert.ok(parsePublicHttpUrl("example.com"));
  assert.equal(parsePublicHttpUrl("https://example.com/").hostname, "example.com");
});
