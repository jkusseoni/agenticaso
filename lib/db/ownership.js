/**
 * Workspace / website ownership — identity always from Clerk server-side.
 */
import { randomBytes } from "node:crypto";
import { checkWebsiteSlots } from "../billing/gates.js";
import { assertSchema24CapacityAbsence, countOccupiedDomains } from "./website-capacity.js";

function newId() {
  return `c${Date.now().toString(36)}${randomBytes(8).toString("hex")}`;
}

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ clerkUserId: string, email?: string|null }} opts
 */
export async function getOrCreateWorkspace(db, { clerkUserId, email = null }) {
  if (!clerkUserId) {
    const err = new Error("Missing Clerk user id.");
    err.code = "UNAUTHORIZED";
    throw err;
  }
  const storedEmail = email || null;
  const rows = await db.$queryRaw`
    INSERT INTO "Workspace" ("id", "clerkUserId", "email", "createdAt", "updatedAt")
    VALUES (${newId()}, ${clerkUserId}, ${storedEmail}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("clerkUserId") DO UPDATE
    SET "email" = CASE
          WHEN ${storedEmail}::text IS NULL THEN "Workspace"."email"
          ELSE EXCLUDED."email"
        END,
        "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "id", "clerkUserId", "email", "createdAt", "updatedAt"
  `;
  if (!rows?.[0]) {
    const error = new Error("workspace_upsert_failed");
    error.code = "DB_UNAVAILABLE";
    throw error;
  }
  return rows[0];
}

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ workspaceId: string, domain: string, url: string, brandName?: string, category?: string }} opts
 */
export async function getOrCreateWebsite(db, { workspaceId, domain, url, brandName, category }) {
  const storedUrl = url || null;
  const storedBrand = brandName || null;
  const storedCategory = category || null;
  const rows = await db.$queryRaw`
    INSERT INTO "Website" (
      "id", "workspaceId", "domain", "url", "brandName", "category", "createdAt", "updatedAt"
    )
    VALUES (
      ${newId()}, ${workspaceId}, ${domain}, ${storedUrl}, ${storedBrand}, ${storedCategory},
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )
    ON CONFLICT ("workspaceId", "domain") DO UPDATE
    SET "url" = CASE
          WHEN EXCLUDED."url" IS NULL OR EXCLUDED."url" = '' THEN "Website"."url"
          ELSE EXCLUDED."url"
        END,
        "brandName" = COALESCE(EXCLUDED."brandName", "Website"."brandName"),
        "category" = COALESCE(EXCLUDED."category", "Website"."category"),
        "updatedAt" = CURRENT_TIMESTAMP
    RETURNING "id", "workspaceId", "domain", "url", "brandName", "category", "createdAt", "updatedAt"
  `;
  if (!rows?.[0]) {
    const error = new Error("website_upsert_failed");
    error.code = "DB_UNAVAILABLE";
    throw error;
  }
  return rows[0];
}

/**
 * Allocate a website under the workspace row lock.
 * Callers that already hold Monitoring or MonitoringExecution locks must call
 * this on the same transaction, so the order stays parent row then Workspace.
 * A standalone call locks only Workspace and commits before network work.
 * It does not lock usage, visibility, or monitoring rows.
 */
export async function allocateOwnedWebsite(db, input) {
  if (input.dbIsTransaction || typeof db.$transaction !== "function") return allocateOwnedWebsiteOn(db, input);
  return db.$transaction((tx) => allocateOwnedWebsiteOn(tx, input));
}

async function allocateOwnedWebsiteOn(tx, {
  clerkUserId = null,
  email = null,
  workspaceId = null,
  domain,
  url,
  brandName = null,
  category = null,
  entitlements = null,
}) {
  let workspace = null;
  if (!workspaceId) {
    workspace = await getOrCreateWorkspace(tx, { clerkUserId, email });
    workspaceId = workspace.id;
  }
  const locked = await tx.$queryRaw`
    SELECT "id", "clerkUserId" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE
  `;
  if (!locked[0]) return { ok: false, status: 404, body: { error: "Workspace not found." } };
  if (clerkUserId && locked[0].clerkUserId && locked[0].clerkUserId !== clerkUserId) {
    return { ok: false, status: 404, body: { error: "Workspace not found." } };
  }
  const existing = await tx.$queryRaw`
    SELECT "id", "workspaceId", "domain", "url", "brandName", "category"
    FROM "Website"
    WHERE "workspaceId" = ${workspaceId} AND "domain" = ${domain}
  `;
  if (existing[0]) return { ok: true, created: false, website: existing[0] };
  if (entitlements) {
    let occupied = 0;
    try {
      occupied = await countOccupiedDomains(tx, workspaceId);
    } catch (error) {
      await assertSchema24CapacityAbsence(tx, error);
      const [counted] = await tx.$queryRaw`
        SELECT count(*)::int AS count FROM "Website" WHERE "workspaceId" = ${workspaceId}
      `;
      occupied = Number(counted?.count || 0);
    }
    const slot = checkWebsiteSlots({
      entitlements,
      websiteCount: occupied,
    });
    if (!slot.ok) return { ok: false, status: 402, body: slot.upgrade };
  }
  const website = await getOrCreateWebsite(tx, { workspaceId, domain, url, brandName, category });
  return { ok: true, created: true, website };
}

/**
 * Ensure the website belongs to the Clerk user's workspace.
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ websiteId: string, clerkUserId: string }} opts
 */
export async function assertWebsiteOwnership(db, { websiteId, clerkUserId }) {
  if (![clerkUserId, websiteId].every(value => typeof value === "string" && value.trim())) {
    throw Object.assign(new Error("Not found."), { code: "NOT_FOUND" });
  }
  const website = await db.website.findFirst({
    where: {
      id: websiteId,
      workspace: { clerkUserId },
    },
    include: { workspace: true },
  });
  if (!website) {
    const err = new Error("Website not found.");
    err.code = "NOT_FOUND";
    throw err;
  }
  return website;
}

/**
 * Ensure the audit belongs to the Clerk user.
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ auditId: string, clerkUserId: string }} opts
 */
export async function assertAuditOwnership(db, { auditId, clerkUserId }) {
  if (![clerkUserId, auditId].every(value => typeof value === "string" && value.trim())) {
    throw Object.assign(new Error("Not found."), { code: "NOT_FOUND" });
  }
  const audit = await db.audit.findFirst({
    where: {
      id: auditId,
      website: { workspace: { clerkUserId } },
    },
    include: {
      website: true,
      aiTests: true,
      competitors: true,
      perception: true,
      questions: { include: { question: true }, orderBy: { sortOrder: "asc" } },
      monitoringExecution: { select: { id: true } },
      visibilityOperation: { select: { purpose: true } },
    },
  });
  if (!audit) {
    const err = new Error("Audit not found.");
    err.code = "NOT_FOUND";
    throw err;
  }
  return audit;
}
