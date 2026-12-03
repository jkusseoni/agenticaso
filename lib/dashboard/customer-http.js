import { diagnoseAudit } from "../ai/diagnosis/diagnose.js";
import { generateAuditFixes, persistIssueFix, publicFix } from "../ai/generate-fix.js";
import { upgradePayload } from "../billing/entitlements.js";
import { compareAudits } from "../db/compare.js";
import { assertAuditOwnership, assertWebsiteOwnership } from "../db/ownership.js";
import { listAuditsForUser } from "../db/persist.js";
import { compactAuditListItem, shapeOwnedAudit } from "../db/shape-audit.js";

const AUDIT_INCLUDE_NOTE = "Saved report. Retrieval does not reserve usage or call providers.";

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

function unavailable() {
  return json({ error: "Saved reports are temporarily unavailable." }, 503);
}

function auditKind(audit) {
  if (audit?.monitoringExecution?.id) return "monitoring";
  if (audit?.visibilityOperation?.purpose === "visibility") return "visibility";
  return "saved";
}

function customerAudit(audit) {
  const shaped = shapeOwnedAudit(audit);
  if (!shaped) return null;
  return {
    ...shaped,
    startedAt: audit.startedAt || null,
    completedAt: audit.completedAt || null,
    createdAt: audit.createdAt || null,
    kind: auditKind(audit),
    retrieval: AUDIT_INCLUDE_NOTE,
  };
}

function customerListItem(audit) {
  return {
    ...compactAuditListItem(audit),
    website: audit.website
      ? {
          id: audit.website.id,
          domain: audit.website.domain,
          brandName: audit.website.brandName,
          url: audit.website.url,
        }
      : null,
    kind: auditKind(audit),
    providerMetrics: audit.providerMetrics || null,
  };
}

function readBounds(url) {
  const limit = Number(url.searchParams.get("limit"));
  const offset = Number(url.searchParams.get("offset"));
  return {
    limit: Number.isFinite(limit) ? limit : 20,
    offset: Number.isFinite(offset) ? offset : 0,
  };
}

export async function listCustomerAudits(gate, request) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  const url = new URL(request.url);
  const bounds = readBounds(url);
  const websiteId = String(url.searchParams.get("websiteId") || "").trim();
  const rows = await listAuditsForUser(gate.prisma, {
    clerkUserId: gate.userId,
    websiteId: websiteId || undefined,
    limit: bounds.limit,
    offset: bounds.offset,
  });
  const take = Math.min(50, Math.max(1, Number(bounds.limit) || 20));
  const skip = Math.min(200, Math.max(0, Number(bounds.offset) || 0));
  return json({
    audits: rows.map(customerListItem),
    limit: take,
    offset: skip,
    nextOffset: rows.length === take ? skip + take : null,
  });
}

export async function readCustomerAudit(gate, auditId) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  try {
    const audit = await assertAuditOwnership(gate.prisma, { auditId, clerkUserId: gate.userId });
    return json({ audit: customerAudit(audit) });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
}

export async function compareCustomerAudits(gate, auditId, previousId) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  try {
    const current = await assertAuditOwnership(gate.prisma, { auditId, clerkUserId: gate.userId });
    const previous = await assertAuditOwnership(gate.prisma, { auditId: previousId, clerkUserId: gate.userId });
    if (current.websiteId !== previous.websiteId) return json({ error: "Not found." }, 404);
    return json({ comparison: compareAudits(current, previous) });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
}

export async function diagnoseCustomerAudit(gate, auditId) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  try {
    const audit = await assertAuditOwnership(gate.prisma, { auditId, clerkUserId: gate.userId });
    const diagnosis = diagnoseAudit(shapeOwnedAudit(audit));
    const advanced = gate.entitlements?.entitlements?.advancedDiagnosis === true;
    return json({
      auditId: diagnosis.auditId,
      issues: advanced ? diagnosis.issues : (diagnosis.issues || []).slice(0, 2),
      summary: diagnosis.summary,
      limited: !advanced,
      evidence: "observed",
    });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
}

export async function listCustomerFixes(gate, auditId) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  try {
    const audit = await assertAuditOwnership(gate.prisma, { auditId, clerkUserId: gate.userId });
    const rows = await gate.prisma.fix.findMany({
      where: { auditId: audit.id, workspaceId: audit.website.workspaceId },
      orderBy: { category: "asc" },
      take: 20,
    });
    return json({
      fixes: rows.map(publicFix),
      generation: "deterministic",
      providerExecution: "not_used",
    });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
}

export async function createCustomerFixes(gate, auditId, body = {}) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  if (gate.entitlements?.entitlements?.advancedDiagnosis !== true) {
    return json(upgradePayload({
      planId: gate.entitlements?.planId,
      feature: "advancedDiagnosis",
      message: "Upgrade to Pro to generate actionable fixes.",
    }), 402);
  }
  try {
    const audit = await assertAuditOwnership(gate.prisma, { auditId, clerkUserId: gate.userId });
    const shaped = shapeOwnedAudit(audit);
    const diagnosis = diagnoseAudit(shaped);
    const issueId = String(body.issueId || "").trim();
    if (issueId) {
      const issue = (diagnosis.issues || []).find((item) => item.id === issueId);
      if (!issue) return json({ error: "That recommendation is not supported by this audit." }, 404);
      const saved = await persistIssueFix({
        prisma: gate.prisma,
        auditId: audit.id,
        workspaceId: audit.website.workspaceId,
        issue,
        audit: shaped,
      });
      return json({ fix: saved.fix, persisted: saved.persisted, providerExecution: "not_used" });
    }
    const fixes = await generateAuditFixes({
      prisma: gate.prisma,
      auditId: audit.id,
      workspaceId: audit.website.workspaceId,
      audit: shaped,
      diagnosisData: diagnosis,
    });
    return json({
      fixes: fixes.map(publicFix),
      providerExecution: "not_used",
      note: "Suggestions are review-only. They do not change the website.",
    });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
}

export async function exportCustomerAudit(gate, auditId) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  const nested = gate.entitlements?.entitlements;
  const exportsFlag = nested?.exports;
  const allowed = nested != null && (exportsFlag == null || (exportsFlag !== 0 && exportsFlag !== false));
  if (!allowed) {
    return json(upgradePayload({
      planId: gate.entitlements?.planId,
      feature: "exports",
      message: "Exports require Pro.",
    }), 402);
  }
  try {
    const audit = await assertAuditOwnership(gate.prisma, { auditId, clerkUserId: gate.userId });
    return json({ audit: redactExportValue(customerAudit(audit)), exportedAt: null });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
}

function publicAlert(row) {
  return {
    id: row.id,
    websiteId: row.websiteId,
    auditId: row.auditId || null,
    type: row.type,
    severity: row.severity,
    title: row.title,
    description: row.description,
    read: row.read === true,
    createdAt: row.createdAt,
    website: row.website ? { domain: row.website.domain } : null,
    deliveryStatus: "unknown",
  };
}

const EXPORT_OMITTED_KEYS = new Set([
  "answer",
  "rawAnswer",
  "operatorNote",
  "credentials",
  "apiKey",
  "secret",
  "billableAiTests",
  "recoveryNote",
]);

function redactExportValue(value) {
  if (Array.isArray(value)) return value.map(redactExportValue);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  const out = {};
  for (const [key, nested] of Object.entries(value)) {
    if (EXPORT_OMITTED_KEYS.has(key)) continue;
    out[key] = redactExportValue(nested);
  }
  return out;
}

export async function listCustomerAlerts(gate, request) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  const url = new URL(request.url);
  const websiteId = String(url.searchParams.get("websiteId") || "").trim();
  const bounds = readBounds(url);
  try {
    if (websiteId) await assertWebsiteOwnership(gate.prisma, { websiteId, clerkUserId: gate.userId });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
  const take = Math.min(20, Math.max(1, Number(bounds.limit) || 20));
  const skip = Math.min(200, Math.max(0, Number(bounds.offset) || 0));
  const rows = await gate.prisma.alert.findMany({
    where: {
      website: { workspace: { clerkUserId: gate.userId } },
      ...(websiteId ? { websiteId } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip,
    take,
    include: { website: { select: { domain: true } } },
  });
  return json({
    alerts: rows.map(publicAlert),
    delivery: "Stored alerts are not proof that an email or notification was sent.",
  });
}

export async function markCustomerAlertsRead(gate, body = {}) {
  if (!gate?.prisma || !gate.userId) return unavailable();
  const websiteId = String(body.websiteId || "").trim();
  if (!websiteId) return json({ error: "websiteId is required." }, 422);
  try {
    await assertWebsiteOwnership(gate.prisma, { websiteId, clerkUserId: gate.userId });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return json({ error: "Not found." }, 404);
    throw error;
  }
  const alertId = String(body.alertId || "").trim();
  const markAll = body.all === true;
  if (!alertId && !markAll) return json({ error: "Choose one stored alert, or mark the site's stored alerts read." }, 422);
  const result = await gate.prisma.alert.updateMany({
    where: {
      websiteId,
      website: { workspace: { clerkUserId: gate.userId } },
      read: false,
      ...(alertId ? { id: alertId } : {}),
    },
    data: { read: true },
  });
  return json({ updated: result.count || 0 });
}
