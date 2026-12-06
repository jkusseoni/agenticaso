import { rejectUntrustedSessionMutation } from "@/lib/api/session-mutation";
import { requireClerkUser } from "@/lib/db/auth-gate";
import { createMonitoringHandlers } from "@/lib/monitoring/customer-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request, ctx) {
  const rejected = await rejectUntrustedSessionMutation(request);
  if (rejected) return rejected;
  const gate = await requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  if (!gate.prisma) return Response.json({ error: "Monitoring is temporarily unavailable." }, { status: 503 });
  const { id } = await ctx.params;
  return createMonitoringHandlers({
    resolveActor: async () => ({ userId: gate.userId, entitlements: gate.entitlements }),
    getDb: async () => gate.prisma,
  }).PATCH(request, id);
}

export async function GET(request, ctx) {
  const gate = await requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  if (!gate.prisma) return Response.json({ error: "Monitoring is temporarily unavailable." }, { status: 503 });
  const { id } = await ctx.params;
  const response = await createMonitoringHandlers({
    resolveActor: async () => ({ userId: gate.userId, entitlements: gate.entitlements }),
    getDb: async () => gate.prisma,
  }).GET(request, id);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export function POST() {
  return Response.json({ error: "Method not allowed." }, { status: 405, headers: { Allow: "GET, PATCH" } });
}
