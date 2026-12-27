import { getEntitlements, canRunVisibility, VISIBILITY_PRO_REQUIRED } from "../billing/entitlements.js";
import { rejectUntrustedSessionMutation } from "../api/session-mutation.js";
import { readCommittedVisibility, validateVisibilityIdempotencyKey } from "../billing/visibility-durable.js";
import {
  VISIBILITY_V2_ACTION,
  VISIBILITY_V2_PER_HOUR,
  visibilityV2Identity,
} from "../api/request-rate-limit.js";

/**
 * HTTP behavior for POST /api/visibility/v2.
 * The route supplies the live Clerk and database dependencies.
 * Tests can call this function without importing Clerk.
 */
export async function handleVisibilityV2Post(req, deps) {
  const startedAt = new Date();
  try {
    const rejected = await rejectUntrustedSessionMutation(req);
    if (rejected) return rejected;
    const { userId } = await deps.auth();
    if (!userId) {
      return Response.json({ error: "Please sign in to run an AI-visibility check." }, { status: 401 });
    }
    const client = await deps.clerkClient();
    const user = await client.users.getUser(userId);
    const email =
      user?.primaryEmailAddress?.emailAddress || user?.emailAddresses?.[0]?.emailAddress || null;

    const billing = await loadEntitlementsForUser(userId, email, deps);
    const plan = billing.entitlements;

    const body = await req.json().catch(() => ({}));
    const statusOnly = Object.hasOwn(body, "statusUrl");
    const validated = deps.validateStoreUrl(statusOnly ? body.statusUrl : body.url);
    if (!validated.ok) return Response.json({ error: validated.error }, { status: 422 });
    let idempotencyKey;
    try {
      idempotencyKey = validateVisibilityIdempotencyKey(body.idempotencyKey);
    } catch {
      return Response.json({ error: "A valid idempotency key is required.", code: "idempotency_key_required" }, { status: 400 });
    }
    if (!billing.prisma) {
      return Response.json({ error: "Visibility check is temporarily unavailable." }, { status: 503 });
    }
    if (!canRunVisibility(plan)) return Response.json(VISIBILITY_PRO_REQUIRED, { status: 402 });
    const rate = await deps.consumeHashedRateLimit(billing.prisma, {
      identity: visibilityV2Identity(userId),
      action: VISIBILITY_V2_ACTION,
      limit: VISIBILITY_V2_PER_HOUR,
    });
    if (!rate.ok) {
      return Response.json(
        { error: rate.unavailable ? "Visibility check is temporarily unavailable." : "Rate limit hit — try later." },
        { status: rate.unavailable ? 503 : 429 }
      );
    }

    if (statusOnly) {
      const result = await readCommittedVisibility(billing.prisma, {
        workspaceId: billing.workspace.id, idempotencyKey, url: validated.href,
      });
      return Response.json(result || { billingStatus: "unconfirmed" }, {
        status: result ? 200 : 202,
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    const result = await deps.runVisibilityAuditV2({
      requirePro: true,
      url: body.url,
      brand: body.brand,
      question: body.question,
      questions: body.questions,
      commerceSignals: body.commerceSignals,
      scanSignals: body.scanSignals,
      entitlements: plan,
      usage: billing.usage,
      workspace: billing.workspace,
      prisma: billing.prisma,
      clerkUserId: userId,
      idempotencyKey,
      email,
      startedAt,
    });

    if (!result.ok) {
      return Response.json(result.body, { status: result.status });
    }
    return Response.json(result.payload);
  } catch (e) {
    console.error("visibility v2 error:", e?.code || "visibility_error");
    return Response.json({
      error: "Visibility check is temporarily unavailable.",
      code: "billing_unconfirmed",
      billingStatus: "unconfirmed",
    }, { status: 503 });
  }
}

async function loadEntitlementsForUser(userId, email, deps) {
  if (!deps.isDatabaseConfigured()) {
    return {
      entitlements: deps.getEntitlements(null),
      usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
      workspace: null,
      prisma: null,
    };
  }
  const prisma = deps.getPrisma();
  if (!prisma) {
    return {
      entitlements: deps.getEntitlements(null),
      usage: { aiTests: 0, audits: 0, monitoringRuns: 0 },
      workspace: null,
      prisma: null,
    };
  }
  const workspace = await deps.getOrCreateWorkspace(prisma, { clerkUserId: userId, email });
  const full = await prisma.workspace.findUnique({
    where: { id: workspace.id },
    include: { subscription: true, _count: { select: { websites: true } } },
  });
  const entitlements = getEntitlements(full?.subscription);
  if (!canRunVisibility(entitlements)) return { entitlements, workspace: full, prisma };
  const ctx = await deps.loadBillingContext(prisma, full);
  return { ...ctx, workspace: full, prisma };
}
