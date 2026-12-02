import { requireClerkUser } from "@/lib/db/auth-gate";
import { handleReconciliationRequest } from "@/lib/monitoring/reconciliation-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Operator entry for monitoring reconciliation. Clerk authentication happens
 * before any database lock. The request body cannot choose the operator.
 * The monitoring cron credential is not an authorization input.
 * Visibility grants do not authorize this route.
 */
export async function POST(request) {
  const gate = await requireClerkUser();
  if (!gate.ok) return gate.response;
  if (!gate.prisma) {
    return Response.json({ error: "Reconciliation is temporarily unavailable." }, {
      status: 503,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  return handleReconciliationRequest(gate.prisma, request, { userId: gate.userId });
}

export function GET() {
  return Response.json({ error: "Method not allowed." }, {
    status: 405,
    headers: { Allow: "POST", "Cache-Control": "private, no-store" },
  });
}
