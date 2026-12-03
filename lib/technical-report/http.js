import { readLimitedBody } from "../lead/report-guards.js";
import { rejectUntrustedSessionMutation } from "../api/session-mutation.js";
import {
  TECHNICAL_REPORT_ACTION,
  TECHNICAL_REPORT_PER_HOUR,
  claimTechnicalReport,
  completeTechnicalReport,
  failTechnicalReport,
  listTechnicalReports,
  publicTechnicalReport,
  readTechnicalReport,
  technicalFingerprint,
  technicalReportKey,
  technicalResult,
} from "./report.js";

export const TECHNICAL_REPORT_MAX_BYTES = 4096;

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

function unavailable() {
  return json({ error: "Saved reports are temporarily unavailable." }, 503);
}

function bounds(url) {
  const limit = Number(url.searchParams.get("limit"));
  const offset = Number(url.searchParams.get("offset"));
  return {
    limit: Math.min(50, Math.max(1, Number.isFinite(limit) ? limit : 20)),
    offset: Math.min(200, Math.max(0, Number.isFinite(offset) ? offset : 0)),
  };
}

async function workspace(deps) {
  const gate = await deps.requireClerkUser({ withBilling: true });
  if (!gate.ok) return gate;
  if (!gate.prisma || !deps.isDatabaseConfigured()) return { ok: false, response: unavailable() };
  return { ok: true, gate };
}

export async function handleTechnicalReportPost(request, deps) {
  const rejected = await rejectUntrustedSessionMutation(request);
  if (rejected) return rejected;
  const opened = await workspace(deps);
  if (!opened.ok) return opened.response;
  const { gate } = opened;
  const bodyRead = await readLimitedBody(request, TECHNICAL_REPORT_MAX_BYTES);
  if (bodyRead.error) return json({ error: "Request body too large." }, bodyRead.error === "too_large" ? 413 : 400);
  let body;
  try {
    body = JSON.parse(bodyRead.text);
  } catch {
    return json({ error: "Send a website URL and request key." }, 422);
  }
  const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  if (keys.length !== 2 || !keys.includes("url") || !keys.includes("idempotencyKey")) {
    return json({ error: "Send only a website URL and request key." }, 422);
  }
  const validated = deps.validateStoreUrl(body.url);
  const idempotencyKey = technicalReportKey(body.idempotencyKey);
  if (!validated.ok || !idempotencyKey) return json({ error: validated.ok ? "Send a valid request key." : validated.error }, 422);

  const fingerprint = technicalFingerprint(validated.href);
  const existing = await readTechnicalReport(gate.prisma, { workspaceId: gate.workspace.id, idempotencyKey });
  if (existing && (existing.requestFingerprint !== fingerprint || existing.sourceUrl !== validated.href)) {
    return json({ error: "This request key was already used for a different website.", code: "idempotency_conflict" }, 409);
  }
  if (existing?.status === "completed") {
    if (!existing.websiteId) return json({ error: "The save did not finish. Retry the same request.", code: "ambiguous" }, 503);
    return json({ report: publicTechnicalReport(existing), replay: true });
  }
  if (existing?.status === "pending" && existing.leaseExpiresAt && new Date(existing.leaseExpiresAt).getTime() > Date.now()) {
    return json({ report: publicTechnicalReport(existing), pending: true }, 202);
  }

  const rate = await deps.consumeHashedRateLimit(gate.prisma, {
    identity: gate.userId,
    action: TECHNICAL_REPORT_ACTION,
    limit: TECHNICAL_REPORT_PER_HOUR,
  });
  if (!rate.ok) {
    return json(
      { error: rate.unavailable ? "Saved reports are temporarily unavailable." : "Too many report saves. Please try again later." },
      rate.unavailable ? 503 : 429,
    );
  }

  const claimed = await claimTechnicalReport(gate.prisma, {
    workspaceId: gate.workspace.id,
    sourceUrl: validated.href,
    domain: validated.domain,
    idempotencyKey,
  });
  if (claimed.decision === "replay") {
    if (claimed.report?.status === "completed" && !claimed.report.websiteId) return unavailable();
    return json({ report: publicTechnicalReport(claimed.report), replay: true });
  }
  if (claimed.decision === "pending") return json({ report: publicTechnicalReport(claimed.report), pending: true }, 202);
  if (claimed.decision === "conflict") return json({ error: "This request key was already used for a different website.", code: "idempotency_conflict" }, 409);
  if (claimed.decision === "exhausted") return json({ error: "This report request can no longer be retried.", code: "retry_exhausted" }, 409);
  if (claimed.decision === "slot") return claimed.slot.response;
  if (claimed.decision !== "claimed") return unavailable();

  let scan;
  try {
    scan = await deps.scanStore(validated.href);
  } catch {
    await failTechnicalReport(gate.prisma, { id: claimed.id, workspaceId: gate.workspace.id, fence: claimed.fence }).catch(() => {});
    return json({ error: "The technical scan did not finish.", code: "scan_failed" }, 502);
  }
  const result = technicalResult(scan);
  if (!result) {
    await failTechnicalReport(gate.prisma, { id: claimed.id, workspaceId: gate.workspace.id, fence: claimed.fence }).catch(() => {});
    return json({ error: scan?.error || "The technical scan did not finish.", code: "scan_failed" }, 422);
  }
  let saved;
  try {
    saved = await completeTechnicalReport(gate.prisma, {
      id: claimed.id, workspaceId: gate.workspace.id, fence: claimed.fence, result,
    });
  } catch {
    saved = null;
  }
  if (saved?.status === "completed" && saved.websiteId) return json({ report: publicTechnicalReport(saved) }, 201);
  if (saved) return json({ error: "The save did not finish. Retry the same request.", code: "ambiguous" }, 503);
  const persisted = await readTechnicalReport(gate.prisma, {
    workspaceId: gate.workspace.id, idempotencyKey,
  }).catch(() => null);
  if (persisted?.status === "completed" && persisted.websiteId) return json({ report: publicTechnicalReport(persisted), replay: true });
  return json({ error: "The save did not finish. Retry the same request.", code: "ambiguous" }, 503);
}

export async function handleTechnicalReportList(request, deps) {
  const opened = await workspace(deps);
  if (!opened.ok) return opened.response;
  const { limit, offset } = bounds(new URL(request.url));
  const rows = await listTechnicalReports(opened.gate.prisma, {
    workspaceId: opened.gate.workspace.id, limit, offset,
  });
  return json({
    reports: rows.map((row) => ({
      id: row.id,
      websiteId: row.websiteId ?? null,
      sourceUrl: row.sourceUrl,
      scannedAt: row.status === "completed" && row.websiteId ? row.scannedAt : null,
      overallScore: row.status === "completed" && row.websiteId ? row.overallScore : null,
      status: row.status,
      scannerVersion: row.scannerVersion,
      createdAt: row.createdAt,
      kind: "technical",
    })),
    limit,
    offset,
    nextOffset: rows.length === limit ? offset + limit : null,
  });
}

export async function handleTechnicalReportRead(request, deps, id) {
  const opened = await workspace(deps);
  if (!opened.ok) return opened.response;
  const row = await readTechnicalReport(opened.gate.prisma, { workspaceId: opened.gate.workspace.id, id });
  if (!row) return json({ error: "Not found." }, 404);
  return json({ report: publicTechnicalReport(row) });
}
