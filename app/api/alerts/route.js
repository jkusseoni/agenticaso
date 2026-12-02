import { rejectUntrustedSessionMutation } from "@/lib/api/session-mutation";
import { requireClerkUser } from "@/lib/db/auth-gate";
import { listCustomerAlerts, markCustomerAlertsRead } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const alertRouteDeps = { requireClerkUser };

export async function GET(request) {
  const gate = await alertRouteDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  return listCustomerAlerts(gate, request);
}

export async function PATCH(request) {
  const rejected = await rejectUntrustedSessionMutation(request);
  if (rejected) return rejected;
  const gate = await alertRouteDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  const body = await request.json().catch(() => ({}));
  return markCustomerAlertsRead(gate, body);
}
