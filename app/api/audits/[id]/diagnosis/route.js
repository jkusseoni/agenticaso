import { requireClerkUser } from "@/lib/db/auth-gate";
import { diagnoseCustomerAudit } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const auditDiagnosisDeps = { requireClerkUser };

export async function GET(_request, ctx) {
  const gate = await auditDiagnosisDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  return diagnoseCustomerAudit(gate, id);
}
