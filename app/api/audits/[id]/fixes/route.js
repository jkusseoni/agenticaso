import { rejectUntrustedSessionMutation } from "@/lib/api/session-mutation";
import { requireClerkUser } from "@/lib/db/auth-gate";
import { createCustomerFixes, listCustomerFixes } from "@/lib/dashboard/customer-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const auditFixDeps = { requireClerkUser };

async function gateFor() {
  const gate = await auditFixDeps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return { response: gate.response };
  return { gate };
}

export async function GET(_request, ctx) {
  const opened = await gateFor();
  if (opened.response) return opened.response;
  const { id } = await ctx.params;
  return listCustomerFixes(opened.gate, id);
}

export async function POST(request, ctx) {
  const rejected = await rejectUntrustedSessionMutation(request);
  if (rejected) return rejected;
  const opened = await gateFor();
  if (opened.response) return opened.response;
  const { id } = await ctx.params;
  const body = await request.json().catch(() => ({}));
  return createCustomerFixes(opened.gate, id, body);
}
