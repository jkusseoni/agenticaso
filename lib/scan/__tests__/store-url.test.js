import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { validateStoreUrl as fromAudit } from "../../ai/audit.js";
import { extractImportSpecifiers } from "../../testing/client-import-graph.js";
import { validateStoreUrl } from "../store-url.js";

const REJECTED_PUBLIC = "Send a valid public store URL.";
const REJECTED_VALID = "Send a valid store URL.";

describe("pure store URL validation", () => {
  it("preserves accepted public http(s) URLs and www stripping", () => {
    assert.deepEqual(validateStoreUrl("https://acmefoods.com"), {
      ok: true,
      href: "https://acmefoods.com",
      domain: "acmefoods.com",
    });
    assert.deepEqual(validateStoreUrl("https://www.acme.example/path"), {
      ok: true,
      href: "https://www.acme.example/path",
      domain: "acme.example",
    });
    assert.equal(validateStoreUrl("acmefoods.com").ok, true);
    assert.equal(validateStoreUrl("acmefoods.com").href, "https://acmefoods.com");
    assert.equal(validateStoreUrl("  https://Shop.Example.com/  ").domain, "shop.example.com");
  });

  it("rejects private, IPv6, userinfo, and non-http URLs", () => {
    const cases = [
      ["", REJECTED_VALID],
      ["   ", REJECTED_VALID],
      ["http://localhost", REJECTED_PUBLIC],
      ["http://127.0.0.1", REJECTED_PUBLIC],
      ["http://192.168.0.8", REJECTED_PUBLIC],
      ["http://[::1]/", REJECTED_PUBLIC],
      ["http://user:pass@example.com", REJECTED_PUBLIC],
      ["http://app.localhost", REJECTED_PUBLIC],
      ["ftp://example.com", REJECTED_PUBLIC],
      ["http://10.0.0.1", REJECTED_PUBLIC],
      ["https://metadata.google.internal", REJECTED_PUBLIC],
      ["https://printer.local", REJECTED_PUBLIC],
      ["https://svc.internal", REJECTED_PUBLIC],
      ["https://172.16.1.1", REJECTED_PUBLIC],
      ["https://172.31.255.1", REJECTED_PUBLIC],
    ];
    for (const [url, error] of cases) {
      assert.deepEqual(validateStoreUrl(url), { ok: false, error }, url);
    }
  });

  it("is the same function re-exported from the audit module", () => {
    assert.equal(validateStoreUrl, fromAudit);
    assert.equal(fromAudit("https://acmefoods.com").ok, true);
    assert.equal(fromAudit("http://127.0.0.1").ok, false);
  });

  it("does not import audit, crawler, DNS, Prisma, or provider modules", () => {
    const source = readFileSync(new URL("../store-url.js", import.meta.url), "utf8");
    assert.deepEqual(extractImportSpecifiers(source), []);
    assert.equal(/\bfrom\s+["']/.test(source), false);
    assert.equal(source.includes("audit.js"), false);
    assert.equal(source.includes("@prisma/client"), false);
    assert.equal(source.includes("node:"), false);
    const audit = readFileSync(new URL("../../ai/audit.js", import.meta.url), "utf8");
    assert.match(audit, /export \{ validateStoreUrl \} from "\.\.\/scan\/store-url\.js"/);
    const capacity = readFileSync(new URL("../../db/website-capacity.js", import.meta.url), "utf8");
    assert.match(capacity, /from "\.\.\/scan\/store-url\.js"/);
    assert.equal(capacity.includes("../ai/audit.js"), false);
  });
});
