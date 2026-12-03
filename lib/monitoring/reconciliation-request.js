import { readLimitedBody, readSiteOrigin } from "../lead/report-guards.js";
import {
  MONITORING_RECONCILE_ACTION,
  MONITORING_RECONCILE_PER_HOUR,
  consumeHashedRateLimit,
} from "../api/request-rate-limit.js";
import { reconcileMonitoringAsClerk } from "./reconciliation.js";

const MAX_BODY_BYTES = 4096;

/**
 * Cookie-authenticated operator mutation checks.
 * A cross-site browser request is rejected. The cron secret is not an input.
 * The response never includes evidence, fences, or another operator's review.
 */
export function reconciliationRequestGuards(request, env = process.env) {
  const contentType = request.headers.get("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return { ok: false, status: 415 };
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return { ok: false, status: 403 };
  const origin = request.headers.get("origin");
  const expected = readSiteOrigin(env);
  if (origin) {
    if (!expected || origin !== expected) return { ok: false, status: 403 };
  } else if (site !== "same-origin" && site !== "none") {
    return { ok: false, status: 403 };
  }
  return { ok: true };
}

function json(body, status, extra = {}) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store", ...extra },
  });
}

function statusFor(result) {
  if (result?.status === "denied") return 403;
  if (result?.status === "conflict" || result?.status === "committed") return 409;
  if (result?.status === "rejected") return 422;
  if (result?.status === "released" || result?.status === "recorded" || result?.status === "idempotent") return 200;
  return 422;
}

export async function handleReconciliationRequest(db, request, { userId, reconcile = reconcileMonitoringAsClerk, env = process.env } = {}) {
  if (typeof userId !== "string" || !userId.trim()) return json({ status: "denied" }, 401);
  const guarded = reconciliationRequestGuards(request, env);
  if (!guarded.ok) return json({ status: "denied" }, guarded.status);
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return json({ status: "rejected" }, 413);
  }
  const limited = await consumeHashedRateLimit(db, {
    identity: `${userId}:monitoring-reconcile`,
    action: MONITORING_RECONCILE_ACTION,
    limit: MONITORING_RECONCILE_PER_HOUR,
  });
  if (!limited.ok) {
    return json(
      { error: limited.unavailable ? "Reconciliation is temporarily unavailable." : "Rate limit hit — try later." },
      limited.unavailable ? 503 : 429
    );
  }
  const payload = await readLimitedBody(request, MAX_BODY_BYTES);
  if (payload.error === "too_large") return json({ status: "rejected" }, 413);
  if (payload.error) return json({ status: "rejected" }, 422);
  let body;
  try {
    body = JSON.parse(payload.text || "");
  } catch {
    return json({ status: "rejected" }, 422);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ status: "rejected" }, 422);
  try {
    const result = await reconcile(db, body, { getAuth: async () => ({ userId }) });
    return json({
      status: result?.status || "rejected",
      action: result?.action || null,
      reviewId: result?.reviewId || null,
    }, statusFor(result));
  } catch (error) {
    console.error("monitoring reconciliation failed");
    return json({ error: "Reconciliation is temporarily unavailable." }, 503);
  }
}
