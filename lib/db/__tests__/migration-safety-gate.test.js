import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { reviewMigrationSql, verifyProtectionCatalog } from "../migration-safety-gate.js";

const safeSql = `
CREATE TABLE "Example" ("id" TEXT PRIMARY KEY);
CREATE INDEX "Example_id_idx" ON "Example"("id");
ALTER TABLE "Example" ADD COLUMN "note" TEXT;
`;

const previousDestructiveDiff = `
ALTER TABLE "MonitoringRecoveryReview" DROP CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey";
ALTER TABLE "MonitoringRecoveryReview" DROP CONSTRAINT "MonitoringRecoveryReview_operation_owner_fkey";
ALTER TABLE "Monitoring" RENAME CONSTRAINT "Monitoring_currentExecution_same_monitor_fkey" TO "Monitoring_currentExecutionId_id_fkey";
ALTER TABLE "MonitoringRecoveryReview" RENAME CONSTRAINT "MonitoringRecoveryReview_monitor_owner_fkey" TO "MonitoringRecoveryReview_monitoringId_websiteId_fkey";
`;

test("accepts additive SQL that does not touch protected ownership", () => {
  assert.deepEqual(reviewMigrationSql(safeSql), []);
});

test("rejects the previously proposed destructive ownership diff", () => {
  const violations = reviewMigrationSql(previousDestructiveDiff);
  assert.ok(violations.some((item) => item.includes("MonitoringRecoveryReview_execution_owner_fkey")));
  assert.ok(violations.some((item) => item.includes("MonitoringRecoveryReview_operation_owner_fkey")));
  assert.ok(violations.some((item) => item.includes("Monitoring_currentExecution_same_monitor_fkey")));
  assert.ok(violations.some((item) => item.includes("MonitoringRecoveryReview_monitor_owner_fkey")));
});

test("rejects destructive SQL against protected constraints, indexes, triggers, and columns", () => {
  const samples = [
    'ALTER TABLE "MonitoringRecoveryReview" DROP CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey";',
    'DROP INDEX "MonitoringExecution_one_unresolved_monitor";',
    'DROP INDEX "VisibilityUsageOperation_one_unresolved_workspace";',
    'DROP INDEX "VisibilityUsageOperation_auditId_key";',
    'DROP INDEX "VisibilityUsageOperation_audit_website_key";',
    'DROP TRIGGER "MonitoringRecoveryReview_immutable" ON "MonitoringRecoveryReview";',
    'DROP TABLE "VisibilityRecoveryGrantAudit";',
    'ALTER TABLE "MonitoringRecoveryReview" DISABLE TRIGGER "MonitoringRecoveryReview_no_truncate";',
    'ALTER TABLE "MonitoringRecoveryReview" ADD CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey" FOREIGN KEY ("executionId", "monitoringId", "workspaceId") REFERENCES "MonitoringExecution"("id", "monitoringId", "workspaceId") ON UPDATE CASCADE ON DELETE CASCADE;',
    'ALTER TABLE "MonitoringRecoveryReview" ADD CONSTRAINT "MonitoringRecoveryReview_operation_owner_fkey" FOREIGN KEY ("executionId", "operationId", "workspaceId") REFERENCES "MonitoringExecution"("id", "usageOperationId", "workspaceId") ON UPDATE RESTRICT ON DELETE SET NULL;',
    'ALTER TABLE "MonitoringRecoveryReview" DROP COLUMN "executionId";',
    'ALTER TABLE "Monitoring" RENAME CONSTRAINT "Monitoring_currentExecution_same_monitor_fkey" TO "renamed";',
  ];
  for (const sample of samples) {
    assert.notEqual(reviewMigrationSql(sample).length, 0, sample);
  }
});

test("rejects a weaker visibility unresolved index", () => {
  const sql = `CREATE UNIQUE INDEX "VisibilityUsageOperation_one_unresolved_workspace" ON "VisibilityUsageOperation"("workspaceId") WHERE "status" = 'reserved';`;
  assert.ok(reviewMigrationSql(sql).some((item) => item.includes("unresolved visibility")));
});

test("rejects a weaker partial unique index", () => {
  const sql = `CREATE UNIQUE INDEX "MonitoringExecution_one_unresolved_monitor" ON "MonitoringExecution"("monitoringId") WHERE "phase" IN ('claimed');`;
  assert.ok(reviewMigrationSql(sql).some((item) => item.includes("unresolved")));
});

test("accepts the installed migration definitions", () => {
  const sql = `
    ALTER TABLE "MonitoringRecoveryReview"
      ADD CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey"
      FOREIGN KEY ("executionId", "monitoringId", "workspaceId")
      REFERENCES "MonitoringExecution"("id", "monitoringId", "workspaceId")
      ON UPDATE RESTRICT ON DELETE RESTRICT;
    CREATE UNIQUE INDEX "MonitoringExecution_one_unresolved_monitor"
      ON "MonitoringExecution"("monitoringId")
      WHERE "phase" IN ('claimed', 'provider_started', 'audit_persisted', 'settled', 'reconciliation_required');
  `;
  assert.deepEqual(reviewMigrationSql(sql), []);
});

function catalogDb(overrides = {}) {
  const constraints = overrides.constraints || [
    { name: "MonitoringRecoveryReview_execution_owner_fkey", definition: 'FOREIGN KEY ("executionId", "monitoringId", "workspaceId") REFERENCES "MonitoringExecution"("id", "monitoringId", "workspaceId") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "MonitoringRecoveryReview_operation_owner_fkey", definition: 'FOREIGN KEY ("executionId", "operationId", "workspaceId") REFERENCES "MonitoringExecution"("id", "usageOperationId", "workspaceId") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "MonitoringRecoveryReview_monitor_owner_fkey", definition: 'FOREIGN KEY ("monitoringId", "websiteId") REFERENCES "Monitoring"("id", "websiteId") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "MonitoringRecoveryReview_website_owner_fkey", definition: 'FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "MonitoringRecoveryReview_workspace_fkey", definition: 'FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "Monitoring_currentExecution_same_monitor_fkey", definition: 'FOREIGN KEY ("currentExecutionId", "id") REFERENCES "MonitoringExecution"("id", "monitoringId") ON UPDATE CASCADE ON DELETE RESTRICT' },
    { name: "MonitoringRecoveryReview_action_shape_check", definition: "CHECK ((action = 'escalate_unproven_hold' AND executionId IS NULL AND operationId IS NULL) OR (action IN ('hold', 'release_unstarted')))" },
    { name: "MonitoringRecoveryReview_text_check", definition: "CHECK (idempotencyKey ~ 'x' AND monitoringId IS NOT NULL AND websiteId IS NOT NULL AND operatorId IS NOT NULL AND reason IS NOT NULL AND requestFingerprint ~ 'x')" },
    { name: "MonitoringRecoveryReview_evidence_check", definition: "CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_typeof(beforeState) = 'object' AND jsonb_typeof(afterState) = 'object')" },
    { name: "VisibilityUsageOperation_audit_owner_fkey", definition: 'FOREIGN KEY ("auditId", "websiteId") REFERENCES "Audit"("id", "websiteId") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "VisibilityUsageOperation_website_owner_fkey", definition: 'FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId") ON UPDATE RESTRICT ON DELETE RESTRICT' },
    { name: "VisibilityUsageOperation_audit_pair_check", definition: "CHECK ((auditId IS NULL AND websiteId IS NULL) OR (auditId IS NOT NULL AND websiteId IS NOT NULL))" },
    { name: "VisibilityUsageOperation_fingerprint_check", definition: "CHECK (requestFingerprint IS NULL OR requestFingerprint ~ '^[a-f0-9]{64}$')" },
    { name: "VisibilityUsageOperation_state_check", definition: "CHECK ((purpose = 'monitoring' AND auditId IS NULL AND websiteId IS NULL AND providerStartedAt IS NULL AND requestFingerprint IS NULL AND billableAiTests IS NULL) OR (purpose = 'visibility' AND ((providerStartedAt IS NULL AND auditId IS NULL AND websiteId IS NULL AND billableAiTests IS NULL AND (status <> 'committed' OR requestFingerprint IS NULL) AND (status <> 'released' OR providerStartedAt IS NULL)) OR (providerStartedAt IS NOT NULL AND requestFingerprint IS NOT NULL AND auditId IS NULL AND billableAiTests IS NULL AND status = 'reserved') OR (auditId IS NOT NULL AND websiteId IS NOT NULL AND providerStartedAt IS NOT NULL AND requestFingerprint IS NOT NULL AND billableAiTests IS NOT NULL AND billableAiTests >= 0 AND billableAiTests <= reservedAiTests AND status IN ('reserved', 'committed')))))" },
  ];
  const indexes = overrides.indexes || [{
    name: "MonitoringExecution_one_unresolved_monitor",
    definition: "CREATE UNIQUE INDEX MonitoringExecution_one_unresolved_monitor ON MonitoringExecution USING btree (monitoringId) WHERE phase = ANY (ARRAY['claimed','provider_started','audit_persisted','settled','reconciliation_required'])",
    unique: true,
    valid: true,
  }, {
    name: "VisibilityUsageOperation_one_unresolved_workspace",
    definition: "CREATE UNIQUE INDEX VisibilityUsageOperation_one_unresolved_workspace ON VisibilityUsageOperation USING btree (workspaceId) WHERE purpose = 'visibility' AND status = 'reserved'",
    unique: true,
    valid: true,
  }];
  const triggers = overrides.triggers || [
    { name: "MonitoringRecoveryReview_workspace", enabled: "O", definition: "CREATE TRIGGER MonitoringRecoveryReview_workspace BEFORE INSERT ON MonitoringRecoveryReview EXECUTE FUNCTION reject_monitoring_recovery_review_workspace()" },
    { name: "MonitoringRecoveryReview_immutable", enabled: "O", definition: "CREATE TRIGGER MonitoringRecoveryReview_immutable BEFORE DELETE OR UPDATE ON MonitoringRecoveryReview FOR EACH ROW EXECUTE FUNCTION reject_monitoring_recovery_review_mutation()" },
    { name: "MonitoringRecoveryReview_no_truncate", enabled: "O", definition: "CREATE TRIGGER MonitoringRecoveryReview_no_truncate BEFORE TRUNCATE ON MonitoringRecoveryReview EXECUTE FUNCTION reject_monitoring_recovery_review_mutation()" },
    { name: "VisibilityRecoveryGrantAudit_immutable", enabled: "O", definition: "CREATE TRIGGER VisibilityRecoveryGrantAudit_immutable BEFORE UPDATE OR DELETE ON VisibilityRecoveryGrantAudit EXECUTE FUNCTION reject_visibility_recovery_grant_audit_mutation()" },
    { name: "VisibilityUsageOperation_billing_evidence", enabled: "O", definition: "CREATE TRIGGER VisibilityUsageOperation_billing_evidence BEFORE UPDATE ON VisibilityUsageOperation FOR EACH ROW EXECUTE FUNCTION reject_visibility_billing_evidence_replacement()" },
  ];
  return {
    async $queryRaw(parts) {
      const sql = parts.join(" ");
      if (sql.includes("pg_constraint")) return constraints;
      if (sql.includes("pg_index")) return indexes;
      if (sql.includes("pg_trigger")) return triggers;
      throw new Error("unexpected catalog query");
    },
  };
}

test("accepts an exact live catalog", async () => {
  const catalog = await verifyProtectionCatalog(catalogDb());
  assert.equal(catalog.foreignKeys.length, 8);
  assert.equal(catalog.triggers.length, 5);
});

test("rejects a live catalog whose ownership was weakened", async () => {
  const weakened = catalogDb({
    constraints: [
      { name: "MonitoringRecoveryReview_execution_owner_fkey", definition: 'FOREIGN KEY ("executionId") REFERENCES "MonitoringExecution"("id") ON UPDATE CASCADE ON DELETE SET NULL' },
    ],
    triggers: [
      { name: "MonitoringRecoveryReview_immutable", enabled: "D", definition: "CREATE TRIGGER MonitoringRecoveryReview_immutable BEFORE UPDATE OR DELETE EXECUTE FUNCTION reject_monitoring_recovery_review_mutation()" },
    ],
  });
  await assert.rejects(() => verifyProtectionCatalog(weakened), /execution_owner_fkey|immutable/);
});

test("migration 24 is additive and its ownership catalog is explicit", async () => {
  const sql = readFileSync("prisma/migrations/20261201120000_technical_report_persistence/migration.sql", "utf8");
  assert.deepEqual(reviewMigrationSql(sql), []);
  assert.match(sql, /"overallScore" IS NOT NULL AND "overallScore" BETWEEN 0 AND 100/);
  assert.match(sql, /"foundScore" IS NOT NULL/);
  assert.match(sql, /"understoodScore" IS NOT NULL/);
  assert.match(sql, /"recommendedScore" IS NOT NULL/);
  assert.match(sql, /"boughtScore" IS NOT NULL/);
  assert.match(sql, /CURRENT_TIMESTAMP AT TIME ZONE 'UTC'/);
  const base = catalogDb();
  const technical = catalogDb({
    constraints: undefined,
  });
  const original = technical.$queryRaw;
  technical.$queryRaw = async (parts) => {
    const rows = await original(parts);
    const text = parts.join(" ");
    if (text.includes("pg_constraint")) {
      rows.push(
        { name: "TechnicalReport_website_owner_fkey", definition: 'FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId") ON UPDATE RESTRICT ON DELETE CASCADE' },
        { name: "TechnicalReport_workspace_fkey", definition: 'FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON UPDATE RESTRICT ON DELETE CASCADE' },
        { name: "TechnicalReport_identity_check", definition: "CHECK (char_length(idempotencyKey) BETWEEN 16 AND 80 AND idempotencyKey ~ '^[A-Za-z0-9_-]+$' AND requestFingerprint ~ '^[a-f0-9]{64}$' AND char_length(sourceUrl) BETWEEN 1 AND 2048 AND char_length(scannerVersion) BETWEEN 1 AND 80)" },
        { name: "TechnicalReport_result_check", definition: "CHECK ((status = 'completed' AND overallScore IS NOT NULL AND overallScore BETWEEN 0 AND 100 AND foundScore IS NOT NULL AND foundScore BETWEEN 0 AND 100 AND understoodScore IS NOT NULL AND understoodScore BETWEEN 0 AND 100 AND recommendedScore IS NOT NULL AND recommendedScore BETWEEN 0 AND 100 AND boughtScore IS NOT NULL AND boughtScore BETWEEN 0 AND 100 AND jsonb_typeof(findings) = 'array' AND COALESCE(jsonb_path_exists(findings, 'strict $[*] ? (@.type() != \"object\")'), true) = false AND jsonb_typeof(evidence) = 'object' AND jsonb_typeof(issues) = 'array' AND COALESCE(jsonb_path_exists(issues, 'strict $[*] ? (@.type() != \"object\")'), true) = false AND char_length(verdict) BETWEEN 1 AND 1000 AND char_length(scanScope) BETWEEN 1 AND 1000 AND leaseExpiresAt IS NULL) OR (status IN ('pending', 'failed')))" },
        { name: "TechnicalReport_execution_check", definition: "CHECK (attemptCount BETWEEN 1 AND 3 AND ((status = 'pending' AND executionFence IS NOT NULL AND executionFence ~ '^[a-f0-9]{32}$' AND leaseExpiresAt IS NOT NULL) OR (status IN ('completed', 'failed') AND executionFence IS NULL AND leaseExpiresAt IS NULL)))" },
      );
    }
    if (text.includes("pg_index")) {
      rows.push(
        { name: "TechnicalReport_workspace_key", definition: 'CREATE UNIQUE INDEX "TechnicalReport_workspace_key" ON "TechnicalReport" ("workspaceId", "idempotencyKey")', unique: true, valid: true },
        { name: "TechnicalReport_workspaceId_createdAt_idx", definition: 'CREATE INDEX "TechnicalReport_workspaceId_createdAt_idx" ON "TechnicalReport" ("workspaceId", "createdAt")', unique: false, valid: true },
        { name: "TechnicalReport_websiteId_createdAt_idx", definition: 'CREATE INDEX "TechnicalReport_websiteId_createdAt_idx" ON "TechnicalReport" ("websiteId", "createdAt")', unique: false, valid: true },
      );
    }
    return rows;
  };
  const catalog = await verifyProtectionCatalog(technical, { requireTechnicalReports: true });
  assert.ok(catalog.foreignKeys.some((item) => item.name === "TechnicalReport_workspace_fkey"));
  const weakened = catalogDb();
  await assert.rejects(() => verifyProtectionCatalog(weakened, { requireTechnicalReports: true }), /TechnicalReport_workspace_key/);
  const nullableScores = catalogDb();
  const nullableQuery = nullableScores.$queryRaw;
  nullableScores.$queryRaw = async (parts) => {
    const rows = await nullableQuery(parts);
    const text = parts.join(" ");
    if (text.includes("pg_constraint")) {
      rows.push(
        { name: "TechnicalReport_website_owner_fkey", definition: 'FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId") ON UPDATE RESTRICT ON DELETE CASCADE' },
        { name: "TechnicalReport_workspace_fkey", definition: 'FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON UPDATE RESTRICT ON DELETE CASCADE' },
        { name: "TechnicalReport_identity_check", definition: "CHECK (char_length(idempotencyKey) BETWEEN 16 AND 80 AND idempotencyKey ~ '^[A-Za-z0-9_-]+$' AND requestFingerprint ~ '^[a-f0-9]{64}$' AND char_length(sourceUrl) BETWEEN 1 AND 2048 AND char_length(scannerVersion) BETWEEN 1 AND 80)" },
        { name: "TechnicalReport_result_check", definition: "CHECK (overallScore BETWEEN 0 AND 100 AND foundScore BETWEEN 0 AND 100)" },
        { name: "TechnicalReport_execution_check", definition: "CHECK (attemptCount BETWEEN 1 AND 3 AND status = 'pending' AND executionFence IS NOT NULL AND leaseExpiresAt IS NOT NULL)" },
      );
    }
    if (text.includes("pg_index")) {
      rows.push(
        { name: "TechnicalReport_workspace_key", definition: 'CREATE UNIQUE INDEX "TechnicalReport_workspace_key" ON "TechnicalReport" ("workspaceId")', unique: true, valid: true },
        { name: "TechnicalReport_workspaceId_createdAt_idx", definition: 'CREATE INDEX "TechnicalReport_workspaceId_createdAt_idx" ON "TechnicalReport" ("workspaceId")', unique: false, valid: true },
        { name: "TechnicalReport_websiteId_createdAt_idx", definition: 'CREATE INDEX "TechnicalReport_websiteId_createdAt_idx" ON "TechnicalReport" ("createdAt")', unique: false, valid: true },
      );
    }
    return rows;
  };
  await assert.rejects(() => verifyProtectionCatalog(nullableScores, { requireTechnicalReports: true }), /result_check|workspace_key|createdAt/);
  void base;
});
