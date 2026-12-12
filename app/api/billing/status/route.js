import { getPrisma, isDatabaseConfigured, assertDb } from "@/lib/db";
import { requireClerkUser, mapDbError } from "@/lib/db/auth-gate";
import {
  cancelPaddleSubscription,
  formatPlanPriceLabel,
  PRICING,
  PLAN_IDS,
} from "@/lib/billing";

export const runtime = "nodejs";

function noStore(res) {
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-store, no-cache, must-revalidate");
  headers.set("Pragma", "no-cache");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function pricingPayload() {
  return {
    pro: {
      label: formatPlanPriceLabel(),
      currency: PRICING.currency,
      amountCents: PRICING.proMonthlyCents,
      purchasable: true,
    },
    agency: {
      purchasable: false,
      note: "Contact sales — team management coming soon.",
    },
  };
}

/**
 * GET /api/billing/status
 * Server-derived plan, usage, subscription status — no secrets.
 * Clerk email verification / login flags are not used.
 */
export async function GET() {
  try {
    const gate = await requireClerkUser({ withBilling: true });
    if (!gate.ok) return noStore(gate.response);

    return noStore(Response.json({
      billing: gate.billing || {
        plan: gate.entitlements?.planId || PLAN_IDS.FREE,
        planName: gate.entitlements?.planName || "Free",
        status: gate.entitlements?.status || "none",
        isPaid: gate.isPaid === true,
        usage: gate.usage,
      },
      pricing: pricingPayload(),
    }));
  } catch (e) {
    return noStore(mapDbError(e));
  }
}

/**
 * POST /api/billing/status
 * Body: { action: "cancel" } — cancel at period end (Paddle only).
 * Historical non-Paddle rows are not entitled to Pro and cannot restore Pro.
 */
export async function POST(req) {
  try {
    const gate = await requireClerkUser({ withBilling: true });
    if (!gate.ok) return noStore(gate.response);
    if (!isDatabaseConfigured()) {
      return noStore(Response.json({ error: "Database is not configured yet." }, { status: 503 }));
    }

    const body = await req.json().catch(() => ({}));
    if (body.action !== "cancel") {
      return noStore(Response.json({ error: "Unsupported action." }, { status: 422 }));
    }

    const db = assertDb(getPrisma());
    const sub = gate.workspace?.subscription;
    if (!gate.isPaid || !sub?.providerSubscriptionId) {
      return noStore(Response.json({ error: "No active paid subscription to cancel." }, { status: 422 }));
    }

    const provider = String(sub.provider || "").toLowerCase();
    if (provider !== "paddle") {
      return noStore(Response.json({ error: "No active Paddle subscription to cancel." }, { status: 422 }));
    }

    await cancelPaddleSubscription(sub.providerSubscriptionId, { effectiveFrom: "next_billing_period" });

    await db.subscription.update({
      where: { workspaceId: gate.workspace.id },
      data: { cancelAtPeriodEnd: true },
    });

    return noStore(Response.json({
      ok: true,
      message: "Subscription will cancel at the end of the current period. Your data stays.",
      cancelAtPeriodEnd: true,
    }));
  } catch (e) {
    if (e?.code === "BILLING_NOT_CONFIGURED" || e?.code === "PADDLE_ERROR" || e?.code === "PADDLE_ENV_MISMATCH") {
      return noStore(Response.json({ error: "Cancel failed." }, { status: 502 }));
    }
    return noStore(mapDbError(e));
  }
}
