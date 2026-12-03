import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toBillingStatusView } from "../subscription.js";
import { getEntitlements } from "../entitlements.js";
import { buildAccountStatus } from "../../mcp/account-status.js";
import { remainingFromBillingView } from "../../mcp/upgrade.js";
import { publicTechnicalReport } from "../../technical-report/report.js";
import { visibilityCustomerStatus } from "../visibility-attempt.js";
import { loadTechnicalRequest, markTechnicalRequest, startTechnicalRequest } from "../../technical-report/client-key.js";
import { readOccupiedDomainCount } from "../../db/website-capacity.js";

const sensitive = /wcr_|executionFence|requestFingerprint|reservationId|providerStartedAt|operatorEvidence|api[_-]?key|sk_live/i;

function occupancyDb(state) {
  return {
    async $queryRaw(strings, ...values) {
      const sql = strings.join(" ");
      if (!(sql.includes("UNION") && sql.includes("WebsiteCapacityReservation"))) {
        throw new Error(`unexpected sql ${sql.slice(0, 80)}`);
      }
      const domains = new Set();
      for (const row of state.websites || []) {
        if (row.workspaceId === values[0]) domains.add(String(row.domain).toLowerCase());
      }
      for (const row of state.reservations || []) {
        if (row.workspaceId === values[0] && (row.status === "reserved" || row.status === "held")) {
          domains.add(row.domain);
        }
      }
      if (sql.includes("count(*)")) return [{ occupied: domains.size }];
      return [...domains].map((domain) => ({ domain }));
    },
  };
}

test("occupancy reporting unions reserved and held domains without released or materialized double-count", async () => {
  const db = occupancyDb({
    websites: [{ workspaceId: "ws_a", domain: "Shop.example" }],
    reservations: [
      { workspaceId: "ws_a", domain: "shop.example", status: "reserved" },
      { workspaceId: "ws_a", domain: "held.example", status: "held" },
      { workspaceId: "ws_a", domain: "gone.example", status: "released" },
      { workspaceId: "ws_a", domain: "shop.example", status: "materialized" },
      { workspaceId: "ws_b", domain: "other.example", status: "reserved" },
    ],
  });
  assert.equal(await readOccupiedDomainCount(db, "ws_a", 0), 2);
  const view = toBillingStatusView({
    entitlements: getEntitlements(null),
    usage: { aiTests: 0 },
    websiteCount: 2,
    monitoringCount: 0,
  });
  assert.equal(view.usage.websites.used, 2);
  assert.equal(view.usage.websites.limit, 1);
  const account = buildAccountStatus({ billingView: view, siteUrl: "https://agenticaso.com" });
  assert.equal(account.usage.websites.used, 2);
  assert.equal(account.remaining.websites, 0);
  assert.equal(remainingFromBillingView(view).websites, 0);
  assert.equal(sensitive.test(JSON.stringify(account)), false);
});

test("same-domain reuse stays at one occupied slot and full capacity is a customer 402", async () => {
  const same = occupancyDb({
    websites: [{ workspaceId: "ws_a", domain: "shop.example" }],
    reservations: [{ workspaceId: "ws_a", domain: "shop.example", status: "reserved" }],
  });
  assert.equal(await readOccupiedDomainCount(same, "ws_a", 9), 1);
  const full = toBillingStatusView({
    entitlements: getEntitlements(null),
    usage: {},
    websiteCount: 1,
  });
  assert.equal(full.usage.websites.used, 1);
  assert.equal(full.usage.websites.limit, 1);
  const http = readFileSync("lib/technical-report/http.js", "utf8");
  const durable = readFileSync("lib/billing/visibility-durable.js", "utf8");
  const mcpTool = readFileSync("lib/mcp/tools/run-visibility-audit.js", "utf8");
  assert.match(http, /claimed\.decision === "slot"/);
  assert.match(durable, /CAPACITY_SLOT/);
  assert.match(mcpTool, /result\.status === 402/);
  assert.match(mcpTool, /ENTITLEMENT_REQUIRED/);
});

test("nullable websiteId, failed retry, exhausted, unavailable, and under-review stay customer-safe", () => {
  const pending = publicTechnicalReport({
    id: "tr_1",
    status: "pending",
    sourceUrl: "https://shop.example",
    websiteId: null,
    scannerVersion: "homepage-technical-1",
    createdAt: "t",
    updatedAt: "t",
    overallScore: 90,
    executionFence: "secret-fence",
    requestFingerprint: "abc",
    idempotencyKey: "technical-key-0001",
    reservationId: "wcr_hidden",
  });
  assert.equal(pending.websiteId, null);
  assert.equal(pending.overallScore, undefined);
  assert.equal(pending.executionFence, undefined);
  assert.equal(pending.requestFingerprint, undefined);
  assert.equal(pending.reservationId, undefined);
  const failed = publicTechnicalReport({
    id: "tr_2",
    status: "failed",
    sourceUrl: "https://shop.example",
    websiteId: null,
    scannerVersion: "homepage-technical-1",
    createdAt: "t",
    updatedAt: "t",
    overallScore: 11,
  });
  assert.equal(failed.websiteId, null);
  assert.equal(failed.overallScore, undefined);
  const review = visibilityCustomerStatus({
    usage: { billingStatus: "under_review", notice: "This request is under review. Do not start another check for this result." },
  });
  assert.match(review.notice, /under review/);
  assert.equal(sensitive.test(review.notice), false);
  const http = readFileSync("lib/technical-report/http.js", "utf8");
  assert.match(http, /retry_exhausted/);
  assert.match(http, /scan_failed/);
  assert.match(http, /ambiguous/);
  assert.match(http, /Saved reports are temporarily unavailable/);
  assert.match(http, /websiteId: row\.websiteId \?\? null/);
});

test("idempotency keys continue across capacity, pending, failed, and ambiguous retries", () => {
  const storage = {
    map: new Map(),
    getItem(key) { return this.map.get(key) || null; },
    setItem(key, value) { this.map.set(key, String(value)); },
    removeItem(key) { this.map.delete(key); },
  };
  const first = startTechnicalRequest(storage, "user_a", "https://shop.example", () => "technical-key-0001");
  markTechnicalRequest(storage, "user_a", "https://shop.example", "capacity");
  const retry = startTechnicalRequest(storage, "user_a", "https://shop.example", () => "technical-key-9999");
  assert.equal(retry.idempotencyKey, first.idempotencyKey);
  markTechnicalRequest(storage, "user_a", "https://shop.example", "failed");
  assert.equal(loadTechnicalRequest(storage, "user_a", "https://shop.example").idempotencyKey, first.idempotencyKey);
  const page = readFileSync("app/page.js", "utf8");
  assert.match(page, /res\.status === 402/);
  assert.match(page, /setState\("capacity"\)/);
  assert.match(page, /idempotencyKey: request\.idempotencyKey/);
  const attempt = readFileSync("lib/billing/visibility-attempt.js", "utf8");
  assert.match(attempt, /under_review/);
  assert.match(attempt, /ambiguousBefore/);
});

test("HTTP and MCP occupancy and recovery invocation stay consistent and GET does not mutate", () => {
  const authGate = readFileSync("lib/db/auth-gate.js", "utf8");
  const mcpContext = readFileSync("lib/mcp/context.js", "utf8");
  const ownership = readFileSync("lib/db/ownership.js", "utf8");
  const report = readFileSync("lib/technical-report/report.js", "utf8");
  const http = readFileSync("lib/technical-report/http.js", "utf8");
  const durable = readFileSync("lib/billing/visibility-durable.js", "utf8");
  const recovery = readFileSync("lib/billing/visibility-capacity-recovery.js", "utf8");
  const persist = readFileSync("lib/db/persist.js", "utf8");
  const list = http.slice(http.indexOf("export async function handleTechnicalReportList"));
  const billingGet = readFileSync("app/api/billing/status/route.js", "utf8");
  assert.match(authGate, /readOccupiedDomainCount/);
  assert.match(mcpContext, /readOccupiedDomainCount/);
  assert.match(ownership, /countOccupiedDomains/);
  assert.match(report, /recoverAbandonedTechnicalCapacity/);
  assert.match(report, /recoverAbandonedVisibilityCapacity/);
  assert.match(report, /claimTechnicalReport/);
  assert.ok(report.indexOf("recoverAbandonedVisibilityCapacity") < report.indexOf("recoverAbandonedTechnicalCapacity"));
  assert.ok(report.indexOf("await recoverAbandonedTechnicalCapacity") < report.indexOf("return await db.$transaction"));
  assert.match(durable, /recoverAbandonedTechnicalCapacity/);
  assert.match(durable, /recoverAbandonedVisibilityCapacity/);
  assert.match(recovery, /held_capacity_release_not_authorized/);
  assert.match(recovery, /historical_unstarted/);
  assert.match(recovery, /historical_provider_started/);
  assert.match(recovery, /missing_required_reservation/);
  assert.match(recovery, /isHistoricalCapacityAbsence/);
  const occupancy = readFileSync("lib/db/website-capacity.js", "utf8");
  assert.match(occupancy, /to_regclass/);
  assert.match(http, /saved\?\.status === "completed" && saved\.websiteId/);
  assert.equal(list.includes("recoverAbandoned"), false);
  assert.equal(list.includes("recoverExpiredTechnicalReport"), false);
  assert.equal(billingGet.slice(billingGet.indexOf("export async function GET")).includes("recoverAbandoned"), false);
  assert.match(persist, /Missing reservation alone is not proof/);
  assert.match(http, /handleTechnicalReportPost/);
});
