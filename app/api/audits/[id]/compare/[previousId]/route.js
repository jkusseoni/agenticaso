import { requireClerkUser } from "@/lib/db/auth-gate";
import { compareCustomerAudits } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const auditCompareDeps = { requireClerkUser };

export async function GET(_request, ctx) {
  const gate = await auditCompareDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  const { id, previousId } = await ctx.params;
  return compareCustomerAudits(gate, id, previousId);
}
