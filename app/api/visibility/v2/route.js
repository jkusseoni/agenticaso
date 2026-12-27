import { auth, clerkClient } from "@clerk/nextjs/server";
import { getPrisma, isDatabaseConfigured, getOrCreateWorkspace } from "@/lib/db";
import { loadBillingContext, getEntitlements } from "@/lib/billing";
import { consumeHashedRateLimit } from "@/lib/api/request-rate-limit";
import { validateStoreUrl } from "@/lib/ai/audit";
import { runVisibilityAuditV2 } from "@/lib/ai/visibility-v2";
import { handleVisibilityV2Post } from "@/lib/visibility/v2-http";

export const runtime = "nodejs";
export const maxDuration = 240;
export const dynamic = "force-dynamic";

export const visibilityV2Deps = {
  auth,
  clerkClient,
  getPrisma,
  isDatabaseConfigured,
  getOrCreateWorkspace,
  loadBillingContext,
  getEntitlements,
  consumeHashedRateLimit,
  validateStoreUrl,
  runVisibilityAuditV2,
};

/**
 * Multi-AI Audit Engine (v2). Orchestration lives in lib/ai/visibility-v2.js.
 * This handler is the customer HTTP path. The legacy POST /api/visibility stays closed.
 */
export async function POST(req) {
  return handleVisibilityV2Post(req, visibilityV2Deps);
}
