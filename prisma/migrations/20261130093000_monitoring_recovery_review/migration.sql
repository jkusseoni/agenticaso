-- Additive monitoring reconciliation evidence. Does not alter the prior 21 migrations
-- or the visibility review constraints. Ordinary roles cannot update, delete, or
-- truncate these rows. The table owner or a superuser can still disable the trigger.

CREATE TABLE "MonitoringRecoveryReview" (
  "id" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "monitoringId" TEXT NOT NULL,
  "websiteId" TEXT NOT NULL,
  "executionId" TEXT,
  "operationId" TEXT,
  "operatorId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "evidence" JSONB NOT NULL,
  "beforeState" JSONB NOT NULL,
  "afterState" JSONB NOT NULL,
  "requestFingerprint" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CONSTRAINT "MonitoringRecoveryReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MonitoringRecoveryReview_idempotencyKey_key"
  ON "MonitoringRecoveryReview"("idempotencyKey");
CREATE INDEX "MonitoringRecoveryReview_workspaceId_createdAt_idx"
  ON "MonitoringRecoveryReview"("workspaceId", "createdAt");
CREATE INDEX "MonitoringRecoveryReview_executionId_createdAt_idx"
  ON "MonitoringRecoveryReview"("executionId", "createdAt");
CREATE INDEX "MonitoringRecoveryReview_monitoringId_createdAt_idx"
  ON "MonitoringRecoveryReview"("monitoringId", "createdAt");

CREATE UNIQUE INDEX "MonitoringExecution_id_workspaceId_key"
  ON "MonitoringExecution"("id", "workspaceId");
CREATE UNIQUE INDEX "MonitoringExecution_id_monitoringId_workspaceId_key"
  ON "MonitoringExecution"("id", "monitoringId", "workspaceId");
CREATE UNIQUE INDEX "MonitoringExecution_id_usageOperationId_workspaceId_key"
  ON "MonitoringExecution"("id", "usageOperationId", "workspaceId");

ALTER TABLE "MonitoringRecoveryReview"
  ADD CONSTRAINT "MonitoringRecoveryReview_workspace_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "MonitoringRecoveryReview"
  ADD CONSTRAINT "MonitoringRecoveryReview_monitor_owner_fkey"
  FOREIGN KEY ("monitoringId", "websiteId")
  REFERENCES "Monitoring"("id", "websiteId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "MonitoringRecoveryReview"
  ADD CONSTRAINT "MonitoringRecoveryReview_website_owner_fkey"
  FOREIGN KEY ("websiteId", "workspaceId")
  REFERENCES "Website"("id", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "MonitoringRecoveryReview"
  ADD CONSTRAINT "MonitoringRecoveryReview_execution_owner_fkey"
  FOREIGN KEY ("executionId", "monitoringId", "workspaceId")
  REFERENCES "MonitoringExecution"("id", "monitoringId", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "MonitoringRecoveryReview"
  ADD CONSTRAINT "MonitoringRecoveryReview_operation_owner_fkey"
  FOREIGN KEY ("executionId", "operationId", "workspaceId")
  REFERENCES "MonitoringExecution"("id", "usageOperationId", "workspaceId")
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "MonitoringRecoveryReview"
  ADD CONSTRAINT "MonitoringRecoveryReview_action_shape_check"
  CHECK (
    (
      "action" = 'escalate_unproven_hold'
      AND "executionId" IS NULL
      AND "operationId" IS NULL
      AND "monitoringId" IS NOT NULL
    )
    OR (
      "action" IN ('hold', 'release_unstarted')
      AND "executionId" IS NOT NULL
      AND "operationId" IS NOT NULL
      AND "monitoringId" IS NOT NULL
    )
  ),
  ADD CONSTRAINT "MonitoringRecoveryReview_text_check"
  CHECK (
    "idempotencyKey" ~ '^[A-Za-z0-9_-]{16,80}$'
    AND length(btrim("monitoringId")) > 0
    AND length(btrim("websiteId")) > 0
    AND length(btrim("operatorId")) > 0
    AND length(btrim("reason")) BETWEEN 1 AND 500
    AND "requestFingerprint" ~ '^[a-f0-9]{64}$'
  ),
  ADD CONSTRAINT "MonitoringRecoveryReview_evidence_check"
  CHECK (
    jsonb_typeof("evidence") = 'array'
    AND jsonb_array_length("evidence") BETWEEN 1 AND 8
    AND jsonb_typeof("beforeState") = 'object'
    AND jsonb_typeof("afterState") = 'object'
  );

CREATE OR REPLACE FUNCTION reject_monitoring_recovery_review_workspace()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "Monitoring" m
    JOIN "Website" w ON w."id" = m."websiteId"
    WHERE m."id" = NEW."monitoringId"
      AND m."websiteId" = NEW."websiteId"
      AND w."workspaceId" = NEW."workspaceId"
  ) THEN
    RAISE EXCEPTION 'monitoring review workspace mismatch';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "MonitoringRecoveryReview_workspace"
BEFORE INSERT ON "MonitoringRecoveryReview"
FOR EACH ROW EXECUTE FUNCTION reject_monitoring_recovery_review_workspace();

CREATE OR REPLACE FUNCTION reject_monitoring_recovery_review_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'MonitoringRecoveryReview is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "MonitoringRecoveryReview_immutable"
BEFORE UPDATE OR DELETE ON "MonitoringRecoveryReview"
FOR EACH ROW EXECUTE FUNCTION reject_monitoring_recovery_review_mutation();

CREATE TRIGGER "MonitoringRecoveryReview_no_truncate"
BEFORE TRUNCATE ON "MonitoringRecoveryReview"
FOR EACH STATEMENT EXECUTE FUNCTION reject_monitoring_recovery_review_mutation();
