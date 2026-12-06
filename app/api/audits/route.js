import { requireClerkUser } from "@/lib/db/auth-gate";
import { listCustomerAudits } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const auditListDeps = { requireClerkUser };

export async function GET(request) {
  const gate = await auditListDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  return listCustomerAudits(gate, request);
}
