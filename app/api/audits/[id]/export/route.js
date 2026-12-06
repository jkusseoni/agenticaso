import { requireClerkUser } from "@/lib/db/auth-gate";
import { exportCustomerAudit } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const auditExportDeps = { requireClerkUser };

export async function GET(_request, ctx) {
  const gate = await auditExportDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  return exportCustomerAudit(gate, id);
}
