import { rejectUntrustedSessionMutation } from "@/lib/api/session-mutation";
import { requireClerkUser } from "@/lib/db/auth-gate";
import { createMonitoringHandlers } from "@/lib/monitoring/customer-api";

export const runtime = "nodejs";

async function handlersFor(gate) {
  return createMonitoringHandlers({
    resolveActor: async () => ({ userId: gate.userId, entitlements: gate.entitlements }),
    getDb: async () => gate.prisma,
  });
}

export async function GET(request) {
  const gate = await requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  if (!gate.prisma) return Response.json({ error: "Monitoring is temporarily unavailable." }, { status: 503 });
  const handlers = await handlersFor(gate);
  return handlers.GET(request);
}

export async function POST(request) {
  const rejected = await rejectUntrustedSessionMutation(request);
  if (rejected) return rejected;
  const gate = await requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate.response;
  if (!gate.prisma) return Response.json({ error: "Monitoring is temporarily unavailable." }, { status: 503 });
  const handlers = await handlersFor(gate);
  return handlers.POST(request);
}

export function PATCH() {
  return Response.json({ error: "Method not allowed." }, { status: 405, headers: { Allow: "GET, POST" } });
}
