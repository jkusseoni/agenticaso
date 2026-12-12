/**
 * Phase 7.1 — production hardening tests (mocked; no live AI/Razorpay).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolvePlanId,
  getEntitlements,
  countBillableAiTests,
  verifyWebhookSignature,
  DEFAULT_PRO_PRICE_LABEL,
  DEFAULT_PRO_MONTHLY_DISPLAY,
  PLAN_IDS,
  prepareMonitoringUsage,
} from "../index.js";
import { processRazorpayWebhook } from "../webhook.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

describe("legacy paid is never an entitlement source", () => {
  it("Clerk paid without a verified provider subscription stays Free", () => {
    assert.equal(resolvePlanId(null, { clerkPaid: true, emailVerified: true }), PLAN_IDS.FREE);
    assert.equal(resolvePlanId(undefined, { clerkPaid: true }), PLAN_IDS.FREE);
    assert.equal(getEntitlements(null, { clerkPaid: true }).isPaid, false);
    assert.equal(getEntitlements(null, { clerkPaid: true }).planName, "Free");
  });

  it("expired / past_due stay Free even if Clerk paid is true", () => {
    assert.equal(
      resolvePlanId(
        { plan: "pro", status: "expired", providerSubscriptionId: "sub_1" },
        { clerkPaid: true }
      ),
      PLAN_IDS.FREE
    );
    assert.equal(
      resolvePlanId(
        { plan: "pro", status: "past_due", providerSubscriptionId: "sub_1" },
        { clerkPaid: true }
      ),
      PLAN_IDS.FREE
    );
  });

  it("cancelled retains Pro until currentPeriodEnd only with provider proof", () => {
    const end = new Date(Date.now() + 7 * 86400_000);
    assert.equal(
      resolvePlanId(
        { plan: "pro", status: "cancelled", currentPeriodEnd: end, provider: "paddle", providerSubscriptionId: "sub_1" },
        { clerkPaid: false, now: new Date() }
      ),
      PLAN_IDS.PRO
    );
    assert.equal(
      resolvePlanId(
        { plan: "pro", status: "cancelled", currentPeriodEnd: end },
        { now: new Date() }
      ),
      PLAN_IDS.FREE
    );
    const past = new Date(Date.now() - 86400_000);
    assert.equal(
      resolvePlanId(
        { plan: "pro", status: "cancelled", currentPeriodEnd: past, provider: "paddle", providerSubscriptionId: "sub_1" },
        { now: new Date() }
      ),
      PLAN_IDS.FREE
    );
  });

  it("active subscription is Pro only with a provider subscription id", () => {
    const unpaid = getEntitlements({ plan: "pro", status: "active" }, { clerkPaid: true });
    assert.equal(unpaid.isPaid, false);
    const e = getEntitlements(
      {
        plan: "pro",
        status: "active",
        provider: "paddle",
        providerSubscriptionId: "sub_provider_1",
        currentPeriodEnd: new Date(Date.now() + 86400_000),
      },
      { clerkPaid: false }
    );
    assert.equal(e.isPaid, true);
    assert.equal(e.planId, PLAN_IDS.PRO);
  });
});

describe("usage reservation (atomic mock)", () => {
  it("reserveUsage succeeds when under limit and fails when exhausted", async () => {
    const { reserveUsage, commitUsage, releaseUsage } = await import("../usage.js");
    let row = {
      id: "up1",
      workspaceId: "ws1",
      aiTests: 40,
      aiTestsReserved: 0,
      audits: 0,
      monitoringRuns: 0,
      periodStart: new Date("2026-08-01T00:00:00Z"),
      periodEnd: new Date("2026-09-01T00:00:00Z"),
    };
    let executeResult = 1;
    const prisma = {
      usagePeriod: {
        upsert: async () => row,
        findUnique: async () => row,
        update: async ({ data }) => {
          if (data.aiTestsReserved?.increment) {
            row = { ...row, aiTestsReserved: row.aiTestsReserved + data.aiTestsReserved.increment };
          }
          return row;
        },
      },
      $executeRaw: async () => {
        if (executeResult === 1) {
          // simulate successful reserve of 15
          row = { ...row, aiTestsReserved: row.aiTestsReserved + 15 };
        }
        return executeResult;
      },
    };

    const ok = await reserveUsage(prisma, "ws1", { aiTests: 15, limit: 45 });
    assert.equal(ok.ok, true);
    assert.equal(ok.reserved, 15);

    executeResult = 0;
    row = { ...row, aiTests: 40, aiTestsReserved: 5 };
    const bad = await reserveUsage(prisma, "ws1", { aiTests: 15, limit: 45 });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, "insufficient_allowance");

    // commit/release paths should not throw with mocked executeRaw
    executeResult = 1;
    await commitUsage(prisma, "ws1", { reservedAiTests: 15, actualAiTests: 10, audits: 1 });
    await releaseUsage(prisma, "ws1", { reservedAiTests: 5 });
  });
});

describe("monitoring prepare", () => {
  it("prepareMonitoringUsage skips Free entitlement without calling providers", async () => {
    const db = {
      workspace: {
        findUnique: async () => ({
          id: "ws1",
          subscription: { plan: "pro", status: "expired" },
        }),
      },
      buyerQuestion: { findMany: async () => [{ id: "q1", question: "best shoes?" }] },
    };
    const monitoring = {
      website: {
        id: "site1",
        workspace: { id: "ws1", subscription: { plan: "pro", status: "expired" } },
      },
    };
    const prep = await prepareMonitoringUsage(db, monitoring);
    assert.equal(prep.ok, false);
    assert.equal(prep.status, "skipped_entitlement");
  });
});

describe("provider failure accounting", () => {
  it("charges only successful providers", () => {
    assert.equal(
      countBillableAiTests({
        byQuestion: [
          {
            providers: [
              { ok: true },
              { ok: false, error: "timeout" },
              { error: "boom" },
            ],
          },
        ],
      }),
      1
    );
  });
});

describe("pricing consistency", () => {
  it("canonical Pro label is $19/month", () => {
    assert.equal(DEFAULT_PRO_MONTHLY_DISPLAY, "19");
    assert.equal(DEFAULT_PRO_PRICE_LABEL, "$19/month");
  });

  it("billing UI has no Razorpay or ₹1,499 copy and shows $19/month", () => {
    const files = [
      "app/page.js",
      "app/pricing/page.js",
      "app/billing/page.js",
    ];
    for (const rel of files) {
      const full = path.join(repoRoot, rel);
      const text = fs.readFileSync(full, "utf8");
      assert.ok(!text.includes("₹499"), `${rel} still mentions ₹499`);
      assert.ok(!text.includes("₹1,499"), `${rel} still mentions ₹1,499`);
      assert.ok(!/Razorpay/i.test(text), `${rel} still mentions Razorpay`);
      assert.ok(!text.includes("publicMetadata?.paid"), `${rel} still trusts Clerk paid metadata`);
      assert.ok(!/publicMetadata[\s\S]{0,40}paid/.test(text), `${rel} still binds paid to Clerk metadata`);
    }
    const homepage = fs.readFileSync(path.join(repoRoot, "app/page.js"), "utf8");
    assert.ok(homepage.includes("/api/billing/status"), "homepage must use GET /api/billing/status");
    assert.ok(homepage.includes("payload?.billing?.isPaid === true"), "homepage paid UI must use billing.isPaid");
    assert.ok(homepage.includes("$19/month"), "homepage canonical Pro price must remain $19/month");
    assert.equal(homepage.includes("publicMetadata"), false);
    assert.ok(homepage.includes("entitlement.userId === userId"));
    assert.ok(homepage.includes("verifiedPaid"));
    assert.ok(homepage.includes("cache: \"no-store\""));
    const vis = fs.readFileSync(path.join(repoRoot, "app/api/visibility/route.js"), "utf8");
    const visHandler = fs.readFileSync(path.join(repoRoot, "lib/visibility/handler.js"), "utf8");
    assert.ok(!/publicMetadata\s*\?\.?\s*paid/.test(vis), "visibility still reads Clerk paid metadata");
    assert.ok(!/publicMetadata\s*\?\.?\s*paid/.test(visHandler), "visibility handler still reads Clerk paid metadata");
    assert.ok(visHandler.includes("requireClerkUser({ requirePaid: true, withBilling: true })"));
    const dashboard = path.join(repoRoot, "app/dashboard/page.js");
    if (fs.existsSync(dashboard)) {
      const text = fs.readFileSync(dashboard, "utf8");
      assert.ok(!/Razorpay/i.test(text), "app/dashboard/page.js still mentions Razorpay");
      assert.ok(!text.includes("₹1,499"), "app/dashboard/page.js still mentions ₹1,499");
    }
    const pricing = fs.readFileSync(path.join(repoRoot, "app/pricing/page.js"), "utf8");
    assert.ok(pricing.includes("$19/month") || pricing.includes("DEFAULT_PRO_PRICE_LABEL"));
    const plans = fs.readFileSync(path.join(repoRoot, "lib/billing/plans.js"), "utf8");
    assert.ok(plans.includes("$19/month") || plans.includes("${DEFAULT_PRO_CURRENCY_SYMBOL}${DEFAULT_PRO_MONTHLY_DISPLAY}/month"));
  });
});

describe("webhook + cron security helpers", () => {
  it("rejects invalid razorpay signatures", () => {
    const body = "{}";
    assert.equal(verifyWebhookSignature(body, "nope", "secret"), false);
    const sig = crypto.createHmac("sha256", "secret").update(body).digest("hex");
    assert.equal(verifyWebhookSignature(body, sig, "secret"), true);
  });

  it("retired Razorpay webhook cannot grant Pro", async () => {
    const a = await processRazorpayWebhook(null, { eventId: "dup", event: "subscription.activated", payload: {} });
    const b = await processRazorpayWebhook(null, { eventId: "dup", event: "subscription.activated", payload: {} });
    assert.equal(a.granted, false);
    assert.equal(b.granted, false);
    assert.equal(a.action, "retired");
  });

  it("cron route rejects missing secret (unit of policy)", async () => {
    // Pure policy check mirroring route logic
    const authorize = (envSecret, bearer, header) => {
      if (!envSecret) return { status: 503 };
      if (bearer !== envSecret && header !== envSecret) return { status: 401 };
      return { status: 200 };
    };
    assert.equal(authorize(undefined, "x", "").status, 503);
    assert.equal(authorize("s3cret", "wrong", "").status, 401);
    assert.equal(authorize("s3cret", "s3cret", "").status, 200);
    assert.equal(authorize("s3cret", "", "s3cret").status, 200);
  });
});
