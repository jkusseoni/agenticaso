-- Durable monitoring attempts. VisibilityUsageOperation remains the usage ledger.
-- Existing rows gain purpose = visibility through a constant default and are not rewritten.
-- createdAt uses a UTC wall clock so a session TimeZone of Asia/Kolkata cannot shift it.

ALTER TABLE "VisibilityUsageOperation"
  ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'visibility';

ALTER TABLE "VisibilityUsageOperation"
  ADD CONSTRAINT "VisibilityUsageOperation_purpose_check"
  CHECK ("purpose" IN ('visibility', 'monitoring'));

CREATE UNIQUE INDEX "VisibilityUsageOperation_id_workspaceId_key"
  ON "VisibilityUsageOperation"("id", "workspaceId");

CREATE INDEX "VisibilityUsageOperation_purpose_status_idx"
  ON "VisibilityUsageOperation"("purpose", "status");

CREATE UNIQUE INDEX "Website_id_workspaceId_key"
  ON "Website"("id", "workspaceId");

CREATE UNIQUE INDEX "Audit_id_websiteId_key"
  ON "Audit"("id", "websiteId");

CREATE UNIQUE INDEX "Monitoring_id_websiteId_key"
  ON "Monitoring"("id", "websiteId");

CREATE TABLE "MonitoringExecution" (
  "id" TEXT NOT NULL,
  "monitoringId" TEXT NOT NULL,
  "websiteId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "scheduleKey" TEXT NOT NULL,
  "manual" BOOLEAN NOT NULL DEFAULT false,
  "fence" TEXT NOT NULL,
  "phase" TEXT NOT NULL,
  "leaseExpiresAt" TIMESTAMP(3) NOT NULL,
  "usageOperationId" TEXT,
  "auditId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MonitoringExecution_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MonitoringExecution_phase_check" CHECK ("phase" IN (
    'claimed', 'provider_started', 'audit_persisted', 'settled',
    'completed', 'failed', 'reconciliation_required'
  )),
  CONSTRAINT "MonitoringExecution_id_monitoringId_key" UNIQUE ("id", "monitoringId"),
  CONSTRAINT "MonitoringExecution_monitoringId_scheduleKey_key" UNIQUE ("monitoringId", "scheduleKey"),
  CONSTRAINT "MonitoringExecution_usageOperationId_key" UNIQUE ("usageOperationId"),
  CONSTRAINT "MonitoringExecution_auditId_key" UNIQUE ("auditId"),
  CONSTRAINT "MonitoringExecution_usageOperationId_workspaceId_key" UNIQUE ("usageOperationId", "workspaceId"),
  CONSTRAINT "MonitoringExecution_auditId_websiteId_key" UNIQUE ("auditId", "websiteId")
);

CREATE INDEX "MonitoringExecution_workspaceId_phase_idx"
  ON "MonitoringExecution"("workspaceId", "phase");
CREATE INDEX "MonitoringExecution_monitoringId_phase_idx"
  ON "MonitoringExecution"("monitoringId", "phase");

-- One unresolved attempt per monitor, including reconciliation holds.
CREATE UNIQUE INDEX "MonitoringExecution_one_unresolved_monitor"
  ON "MonitoringExecution"("monitoringId")
  WHERE "phase" IN (
    'claimed', 'provider_started', 'audit_persisted', 'settled', 'reconciliation_required'
  );

ALTER TABLE "Monitoring"
  ADD COLUMN "currentExecutionId" TEXT;

CREATE UNIQUE INDEX "Monitoring_currentExecutionId_key" ON "Monitoring"("currentExecutionId");
CREATE UNIQUE INDEX "Monitoring_currentExecutionId_id_key" ON "Monitoring"("currentExecutionId", "id");

ALTER TABLE "MonitoringExecution"
  ADD CONSTRAINT "MonitoringExecution_monitoringId_websiteId_fkey"
  FOREIGN KEY ("monitoringId", "websiteId") REFERENCES "Monitoring"("id", "websiteId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MonitoringExecution"
  ADD CONSTRAINT "MonitoringExecution_websiteId_workspaceId_fkey"
  FOREIGN KEY ("websiteId", "workspaceId") REFERENCES "Website"("id", "workspaceId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MonitoringExecution"
  ADD CONSTRAINT "MonitoringExecution_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MonitoringExecution"
  ADD CONSTRAINT "MonitoringExecution_usageOperationId_workspaceId_fkey"
  FOREIGN KEY ("usageOperationId", "workspaceId") REFERENCES "VisibilityUsageOperation"("id", "workspaceId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MonitoringExecution"
  ADD CONSTRAINT "MonitoringExecution_auditId_websiteId_fkey"
  FOREIGN KEY ("auditId", "websiteId") REFERENCES "Audit"("id", "websiteId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Monitoring"
  ADD CONSTRAINT "Monitoring_currentExecution_same_monitor_fkey"
  FOREIGN KEY ("currentExecutionId", "id") REFERENCES "MonitoringExecution"("id", "monitoringId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
