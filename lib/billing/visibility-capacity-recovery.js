/**
 * Capacity-aware visibility recovery. Unstarted reserved capacity is released
 * with usage on the same transaction. Started or held capacity is retained.
 * Linked audits may materialize after ownership checks, then settle once.
 *
 * Terminal held-capacity release is not enabled: operator authorization only
 * records HOLD reviews. Lease expiry never releases held visibility capacity.
 *
 * Lock protocol: Workspace FOR UPDATE, then VUO FOR UPDATE, then capacity.
 * This module never takes a VUO lock before Workspace.
 */
import { trustedVisibilityEvidence } from "./visibility-durable.js";
import { applyUnstartedVisibilityRelease } from "./visibility-reservation.js";
import { applyVisibilitySettlement } from "./visibility-settlement.js";
import { utcTimestamp } from "../db/utc-timestamp.js";
import {
  canonicalizeCapacityDomain,
  CUSTOMER_CAPACITY_RECOVERY_TAKE,
  isHistoricalCapacityAbsence,
  listExpiredReservedVisibilityCapacity,
  loadVisibilityCapacityReservation,
  lockWorkspaceForUpdate,
  materializeVisibilityCapacityReservation,
  readCapacitySchemaAppliedAt,
} from "../db/website-capacity.js";

const HELD_RELEASE_BLOCKER = "held_capacity_release_not_authorized";

async function loadOwnedWebsite(tx, { websiteId, workspaceId }) {
  const rows = await tx.$queryRaw`
    SELECT "id", "workspaceId", "domain"
    FROM "Website"
    WHERE "id" = ${websiteId} AND "workspaceId" = ${workspaceId}
  `;
  return rows[0] || null;
}

async function materializeHeldReservation(tx, operation, reservation, now) {
  if (!reservation) return { status: "historical" };
  if (reservation.status === "materialized") return { status: "already_materialized" };
  if (reservation.status === "released") return { status: "already_released" };
  if (reservation.status !== "held") {
    return { status: "not_held", blocker: HELD_RELEASE_BLOCKER };
  }
  if (reservation.workspaceId !== operation.workspaceId
      || reservation.requestFingerprint !== operation.requestFingerprint
      || reservation.visibilityOperationId !== operation.id) {
    return { status: "identity_mismatch" };
  }
  if (!operation.websiteId) return { status: "website_missing" };
  const website = await loadOwnedWebsite(tx, {
    websiteId: operation.websiteId,
    workspaceId: operation.workspaceId,
  });
  const domain = canonicalizeCapacityDomain(reservation.domain);
  if (!website || website.workspaceId !== operation.workspaceId || !domain
      || String(website.domain).toLowerCase() !== domain) {
    return { status: "ownership_mismatch" };
  }
  const materialized = await materializeVisibilityCapacityReservation(tx, {
    workspaceId: operation.workspaceId,
    visibilityOperationId: operation.id,
    websiteId: website.id,
    requestFingerprint: operation.requestFingerprint,
    domain,
    now,
  });
  if (!materialized) return { status: "materialize_failed" };
  return { status: "materialized", websiteId: website.id };
}

/**
 * Recover expired unstarted reserved visibility capacity for one workspace.
 * Held capacity is not listed (lease is null) and is never auto-released.
 * Missing reservation is historical only when schema 25 is absent or the
 * VUO was created before schema 25 committed. New missing reservations
 * fail closed. Historical provider-started VUOs stay compatible
 * (manual_review). Historical unstarted VUOs release usage only.
 * Commits independently of a later admission 402.
 */
export async function recoverAbandonedVisibilityCapacity(prisma, {
  workspaceId, now = new Date(), take = CUSTOMER_CAPACITY_RECOVERY_TAKE,
} = {}) {
  if (!prisma || typeof workspaceId !== "string" || !workspaceId) return [];
  let rows = [];
  try {
    rows = await listExpiredReservedVisibilityCapacity(prisma, { workspaceId, now, take });
  } catch {
    return [];
  }
  const recovered = [];
  for (const row of rows) {
    if (!row?.visibilityOperationId) continue;
    try {
      recovered.push(await recoverVisibilityCapacity(prisma, {
        operationId: row.visibilityOperationId,
        workspaceId,
        now,
      }));
    } catch {
      /* bounded best-effort; admission still fail-closes on occupancy */
    }
  }
  return recovered;
}

export async function recoverVisibilityCapacity(prisma, {
  operationId, workspaceId, now = new Date(),
} = {}) {
  if (!prisma?.$transaction || typeof operationId !== "string" || !operationId
      || typeof workspaceId !== "string" || !workspaceId) {
    throw new TypeError("Invalid visibility capacity recovery request");
  }
  return prisma.$transaction(async (tx) => {
    const locked = await lockWorkspaceForUpdate(tx, workspaceId);
    if (!locked) return { status: "not_found", action: "none" };

    const rows = await tx.$queryRaw`
      SELECT "id", "workspaceId", "usagePeriodId", "reservedAiTests", "actualAiTests",
             "status", "purpose", "requestFingerprint", "providerStartedAt",
             "auditId", "websiteId", "billableAiTests", "createdAt"
      FROM "VisibilityUsageOperation"
      WHERE "id" = ${operationId}
        AND "workspaceId" = ${workspaceId}
      FOR UPDATE
    `;
    const operation = rows[0];
    if (!operation || operation.workspaceId !== workspaceId) {
      return { status: "not_found", action: "none" };
    }
    if (operation.purpose === "monitoring") {
      return { status: "monitoring_owned", action: "none" };
    }

    const reservation = await loadVisibilityCapacityReservation(tx, workspaceId, operationId);

    if (operation.status === "committed") {
      const capacity = await materializeHeldReservation(tx, operation, reservation, now);
      return { status: "committed", action: "none", eligibility: "settled", capacity: capacity.status };
    }
    if (operation.status === "released") {
      return { status: "released", action: "none", eligibility: "released", capacity: reservation?.status || "historical" };
    }
    if (operation.status !== "reserved") {
      return { status: "unknown", action: "manual_review" };
    }

    if (!reservation) {
      const schemaAppliedAt = await readCapacitySchemaAppliedAt(tx);
      const historical = isHistoricalCapacityAbsence({
        createdAt: operation.createdAt,
        schemaAppliedAt,
      });
      if (!historical) {
        return {
          status: "missing_reservation",
          action: "none",
          eligibility: "missing_required_reservation",
        };
      }
      if (operation.providerStartedAt || operation.auditId) {
        return {
          status: "reserved",
          action: "manual_review",
          eligibility: "historical_provider_started",
          capacity: "historical",
        };
      }
      const released = await applyUnstartedVisibilityRelease(tx, { operationId, workspaceId, now });
      return { ...released, action: released.status === "released" ? "released" : "none", eligibility: "historical_unstarted" };
    }

    const evidence = trustedVisibilityEvidence(operation);
    if (operation.auditId && evidence != null) {
      const capacity = await materializeHeldReservation(tx, operation, reservation, now);
      if (capacity.status === "identity_mismatch" || capacity.status === "ownership_mismatch"
          || capacity.status === "materialize_failed" || capacity.status === "website_missing") {
        return { status: "unconfirmed", action: "none", capacity: capacity.status };
      }
      const settled = await applyVisibilitySettlement(tx, {
        operationId,
        workspaceId,
        actualAiTests: evidence,
      });
      return {
        status: settled.status,
        action: settled.status === "committed" || settled.status === "already_committed" ? "settled" : "none",
        eligibility: "settle_from_evidence",
        capacity: capacity.status,
      };
    }

    if (operation.providerStartedAt || operation.auditId) {
      return {
        status: "reserved",
        action: "manual_review",
        eligibility: operation.providerStartedAt ? "hold_provider_started" : "evidence_missing",
        capacity: reservation.status,
        blocker: reservation.status === "held" ? HELD_RELEASE_BLOCKER : undefined,
      };
    }

    if (reservation.status !== "reserved") {
      return {
        status: "reserved",
        action: "manual_review",
        eligibility: "hold_provider_started",
        capacity: reservation.status,
        blocker: HELD_RELEASE_BLOCKER,
      };
    }

    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      return {
        status: "reserved",
        action: "none",
        eligibility: "lease_unreadable",
        capacity: "reserved",
      };
    }
    const [leaseState] = await tx.$queryRaw`
      SELECT CASE
        WHEN "leaseExpiresAt" IS NULL THEN 'unreadable'
        WHEN "leaseExpiresAt" > ${utcTimestamp(now)}::timestamp(3) THEN 'active'
        ELSE 'expired'
      END AS lease
      FROM "WebsiteCapacityReservation"
      WHERE "workspaceId" = ${workspaceId}
        AND "visibilityOperationId" = ${operationId}
        AND "purpose" = 'visibility'
        AND "status" = 'reserved'
    `;
    if (!leaseState || leaseState.lease === "unreadable") {
      return {
        status: "reserved",
        action: "none",
        eligibility: "lease_unreadable",
        capacity: "reserved",
      };
    }
    if (leaseState.lease === "active") {
      return {
        status: "reserved",
        action: "none",
        eligibility: "lease_active",
        capacity: "reserved",
      };
    }

    const released = await applyUnstartedVisibilityRelease(tx, { operationId, workspaceId, now });
    return {
      ...released,
      action: released.status === "released" ? "released" : "none",
      eligibility: "release_unstarted",
      capacity: released.status === "released" ? "released" : reservation.status,
    };
  });
}
