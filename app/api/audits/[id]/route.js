import { requireClerkUser } from "@/lib/db/auth-gate";
import { readCustomerAudit } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const auditDetailDeps = { requireClerkUser };

export async function GET(_request, ctx) {
  const gate = await auditDetailDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  return readCustomerAudit(gate, id);
}
