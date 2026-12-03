// app/api/visibility/route.js
// Legacy AI visibility entry. Paid provider execution is closed here.
// The public technical scanner remains POST /api/scan.
// Pro checks still come only from the server-side Paddle subscription.

import { rejectUntrustedSessionMutation } from "@/lib/api/session-mutation";
import { requireClerkUser } from "@/lib/db/auth-gate";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request) {
  try {
    const rejected = await rejectUntrustedSessionMutation(request);
    if (rejected) return rejected;
    const gate = await requireClerkUser({ requirePaid: true, withBilling: true });
    if (!gate.ok) return gate.response;
    return Response.json({
      error: "AI visibility checks are temporarily unavailable.",
      code: "visibility_legacy_closed",
      billingStatus: "not_reserved",
    }, { status: 503 });
  } catch (e) {
    console.error("visibility error:", e?.code || "error");
    return Response.json({
      error: "AI visibility checks are temporarily unavailable.",
      code: "visibility_legacy_closed",
      billingStatus: "not_reserved",
    }, { status: 503 });
  }
}
