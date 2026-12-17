-- Scope MonitoringRecoveryReview idempotency to the owning workspace.
-- The previous unique index made one tenant's key collide with every other tenant.
-- Append-only triggers and ownership foreign keys are unchanged.

DROP INDEX "MonitoringRecoveryReview_idempotencyKey_key";

CREATE UNIQUE INDEX "MonitoringRecoveryReview_workspaceId_idempotencyKey_key"
  ON "MonitoringRecoveryReview"("workspaceId", "idempotencyKey");
