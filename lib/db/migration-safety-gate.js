/**
 * Reviews migration SQL and the live PostgreSQL catalog for the ownership
 * protections Prisma does not fully manage. This is not a drift allowlist:
 * unrelated schema differences still have to be reviewed, and any destructive
 * statement against a protected object fails.
 */

const FOREIGN_KEYS = [
  {
    name: "MonitoringRecoveryReview_execution_owner_fkey",
    table: "MonitoringRecoveryReview",
    columns: ["executionId", "monitoringId", "workspaceId"],
    referencedTable: "MonitoringExecution",
    referencedColumns: ["id", "monitoringId", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "MonitoringRecoveryReview_operation_owner_fkey",
    table: "MonitoringRecoveryReview",
    columns: ["executionId", "operationId", "workspaceId"],
    referencedTable: "MonitoringExecution",
    referencedColumns: ["id", "usageOperationId", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "MonitoringRecoveryReview_monitor_owner_fkey",
    table: "MonitoringRecoveryReview",
    columns: ["monitoringId", "websiteId"],
    referencedTable: "Monitoring",
    referencedColumns: ["id", "websiteId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "MonitoringRecoveryReview_website_owner_fkey",
    table: "MonitoringRecoveryReview",
    columns: ["websiteId", "workspaceId"],
    referencedTable: "Website",
    referencedColumns: ["id", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "MonitoringRecoveryReview_workspace_fkey",
    table: "MonitoringRecoveryReview",
    columns: ["workspaceId"],
    referencedTable: "Workspace",
    referencedColumns: ["id"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "Monitoring_currentExecution_same_monitor_fkey",
    table: "Monitoring",
    columns: ["currentExecutionId", "id"],
    referencedTable: "MonitoringExecution",
    referencedColumns: ["id", "monitoringId"],
    onUpdate: "CASCADE",
    onDelete: "RESTRICT",
  },
  {
    name: "VisibilityUsageOperation_audit_owner_fkey",
    table: "VisibilityUsageOperation",
    columns: ["auditId", "websiteId"],
    referencedTable: "Audit",
    referencedColumns: ["id", "websiteId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "VisibilityUsageOperation_website_owner_fkey",
    table: "VisibilityUsageOperation",
    columns: ["websiteId", "workspaceId"],
    referencedTable: "Website",
    referencedColumns: ["id", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "TechnicalReport_website_owner_fkey",
    table: "TechnicalReport",
    columns: ["websiteId", "workspaceId"],
    referencedTable: "Website",
    referencedColumns: ["id", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "CASCADE",
  },
  {
    name: "TechnicalReport_workspace_fkey",
    table: "TechnicalReport",
    columns: ["workspaceId"],
    referencedTable: "Workspace",
    referencedColumns: ["id"],
    onUpdate: "RESTRICT",
    onDelete: "CASCADE",
  },
  {
    name: "WebsiteCapacityReservation_workspace_fkey",
    table: "WebsiteCapacityReservation",
    columns: ["workspaceId"],
    referencedTable: "Workspace",
    referencedColumns: ["id"],
    onUpdate: "RESTRICT",
    onDelete: "CASCADE",
  },
  {
    name: "WebsiteCapacityReservation_website_owner_fkey",
    table: "WebsiteCapacityReservation",
    columns: ["websiteId", "workspaceId"],
    referencedTable: "Website",
    referencedColumns: ["id", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "WebsiteCapacityReservation_report_fkey",
    table: "WebsiteCapacityReservation",
    columns: ["technicalReportId", "workspaceId"],
    referencedTable: "TechnicalReport",
    referencedColumns: ["id", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
  {
    name: "WebsiteCapacityReservation_operation_fkey",
    table: "WebsiteCapacityReservation",
    columns: ["visibilityOperationId", "workspaceId"],
    referencedTable: "VisibilityUsageOperation",
    referencedColumns: ["id", "workspaceId"],
    onUpdate: "RESTRICT",
    onDelete: "RESTRICT",
  },
];

const CHECKS = [
  {
    name: "MonitoringRecoveryReview_action_shape_check",
    fragments: ["escalate_unproven_hold", "executionId", "operationId", "hold", "release_unstarted"],
  },
  {
    name: "MonitoringRecoveryReview_text_check",
    fragments: ["idempotencyKey", "monitoringId", "websiteId", "operatorId", "reason", "requestFingerprint"],
  },
  {
    name: "MonitoringRecoveryReview_evidence_check",
    fragments: ["evidence", "beforeState", "afterState"],
  },
  {
    name: "VisibilityUsageOperation_audit_pair_check",
    fragments: ["auditId", "websiteId"],
  },
  {
    name: "VisibilityUsageOperation_fingerprint_check",
    fragments: ["requestFingerprint"],
  },
  {
    name: "VisibilityUsageOperation_state_check",
    fragments: ["monitoring", "visibility", "auditId", "websiteId", "providerStartedAt", "requestFingerprint", "billableAiTests", "reservedAiTests", "released", "reserved", "committed"],
  },
  {
    name: "TechnicalReport_identity_check",
    fragments: [
      "char_length(idempotencyKey) BETWEEN 16 AND 80",
      "idempotencyKey ~ '^[A-Za-z0-9_-]+$'",
      "requestFingerprint ~ '^[a-f0-9]{64}$'",
      "char_length(sourceUrl) BETWEEN 1 AND 2048",
      "char_length(scannerVersion) BETWEEN 1 AND 80",
    ],
  },
  {
    name: "TechnicalReport_result_check",
    fragments: [
      "status = 'completed'",
      "overallScore IS NOT NULL",
      "overallScore BETWEEN 0 AND 100",
      "foundScore IS NOT NULL",
      "foundScore BETWEEN 0 AND 100",
      "understoodScore IS NOT NULL",
      "understoodScore BETWEEN 0 AND 100",
      "recommendedScore IS NOT NULL",
      "recommendedScore BETWEEN 0 AND 100",
      "boughtScore IS NOT NULL",
      "boughtScore BETWEEN 0 AND 100",
      "jsonb_typeof(findings) = 'array'",
      "COALESCE(jsonb_path_exists(findings, 'strict $[*] ? (@.type() != object)'), true) = false",
      "jsonb_typeof(evidence) = 'object'",
      "jsonb_typeof(issues) = 'array'",
      "COALESCE(jsonb_path_exists(issues, 'strict $[*] ? (@.type() != object)'), true) = false",
      "char_length(verdict) BETWEEN 1 AND 1000",
      "char_length(scanScope) BETWEEN 1 AND 1000",
      "leaseExpiresAt IS NULL",
      "status IN ('pending', 'failed')",
    ],
  },
  {
    name: "TechnicalReport_execution_check",
    fragments: [
      "attemptCount BETWEEN 1 AND 3",
      "status = 'pending'",
      "executionFence IS NOT NULL",
      "executionFence ~ '^[a-f0-9]{32}$'",
      "leaseExpiresAt IS NOT NULL",
      "status IN ('completed', 'failed')",
      "executionFence IS NULL",
      "leaseExpiresAt IS NULL",
    ],
  },
  {
    name: "TechnicalReport_website_required_when_completed",
    fragments: [
      "status = 'completed'",
      "websiteId IS NOT NULL",
      "status IN ('pending', 'failed')",
    ],
  },
  {
    name: "WebsiteCapacityReservation_identity_check",
    fragments: [
      "char_length(id) BETWEEN 8 AND 80",
      "id ~ '^[A-Za-z0-9_-]+$'",
      "char_length(domain) BETWEEN 1 AND 253",
      "domain = lower(domain)",
      "NOT LIKE '%:%'",
      "char_length(sourceUrl) BETWEEN 1 AND 2048",
      "char_length(idempotencyKey) BETWEEN 16 AND 80",
      "idempotencyKey ~ '^[A-Za-z0-9_-]+$'",
      "requestFingerprint ~ '^[a-f0-9]{64}$'",
      "purpose IN ('technical', 'visibility')",
      "status IN ('reserved', 'held', 'materialized', 'released')",
    ],
  },
  {
    name: "WebsiteCapacityReservation_purpose_check",
    fragments: [
      "purpose = 'technical'",
      "technicalReportId IS NOT NULL",
      "visibilityOperationId IS NULL",
      "purpose = 'visibility'",
      "technicalReportId IS NULL",
      "visibilityOperationId IS NOT NULL",
    ],
  },
  {
    name: "WebsiteCapacityReservation_state_check",
    fragments: [
      "status = 'reserved'",
      "websiteId IS NULL",
      "leaseExpiresAt IS NOT NULL",
      "status = 'held'",
      "purpose = 'visibility'",
      "visibilityOperationId IS NOT NULL",
      "leaseExpiresAt IS NULL",
      "status = 'materialized'",
      "websiteId IS NOT NULL",
      "status = 'released'",
    ],
  },
];

const TRIGGERS = [
  {
    name: "MonitoringRecoveryReview_workspace",
    table: "MonitoringRecoveryReview",
    timing: "BEFORE INSERT",
    functionName: "reject_monitoring_recovery_review_workspace",
  },
  {
    name: "MonitoringRecoveryReview_immutable",
    table: "MonitoringRecoveryReview",
    timing: "BEFORE UPDATE OR DELETE",
    functionName: "reject_monitoring_recovery_review_mutation",
  },
  {
    name: "MonitoringRecoveryReview_no_truncate",
    table: "MonitoringRecoveryReview",
    timing: "BEFORE TRUNCATE",
    functionName: "reject_monitoring_recovery_review_mutation",
  },
  {
    name: "VisibilityRecoveryGrantAudit_immutable",
    table: "VisibilityRecoveryGrantAudit",
    timing: "BEFORE UPDATE OR DELETE",
    functionName: "reject_visibility_recovery_grant_audit_mutation",
  },
  {
    name: "VisibilityUsageOperation_billing_evidence",
    table: "VisibilityUsageOperation",
    timing: "BEFORE UPDATE",
    functionName: "reject_visibility_billing_evidence_replacement",
  },
];

const PARTIAL_INDEX = "MonitoringExecution_one_unresolved_monitor";
const VISIBILITY_PARTIAL_INDEX = "VisibilityUsageOperation_one_unresolved_workspace";
const VISIBILITY_UNIQUE_INDEXES = [
  "VisibilityUsageOperation_auditId_key",
  "VisibilityUsageOperation_audit_website_key",
  VISIBILITY_PARTIAL_INDEX,
];
const CAPACITY_INDEXES = [
  "WebsiteCapacityReservation_workspace_purpose_key",
  "WebsiteCapacityReservation_id_workspaceId_key",
  "WebsiteCapacityReservation_report_key",
  "WebsiteCapacityReservation_operation_key",
  "WebsiteCapacityReservation_occupancy_idx",
  "WebsiteCapacityReservation_workspace_created_idx",
];
const APPROVED_DROP_NOT_NULL = Object.freeze({
  table: "TechnicalReport",
  column: "websiteId",
});
const CAPACITY_REQUIRED_COLUMNS = [
  "id",
  "workspaceId",
  "domain",
  "sourceUrl",
  "purpose",
  "status",
  "idempotencyKey",
  "requestFingerprint",
  "createdAt",
  "updatedAt",
];
const CAPACITY_NULLABLE_COLUMNS = [
  "technicalReportId",
  "visibilityOperationId",
  "websiteId",
  "leaseExpiresAt",
];
const UNRESOLVED_PHASES = [
  "claimed",
  "provider_started",
  "audit_persisted",
  "settled",
  "reconciliation_required",
];

const PROTECTED_TABLES = [
  "MonitoringRecoveryReview",
  "MonitoringExecution",
  "Monitoring",
  "VisibilityRecoveryGrantAudit",
  "WebsiteCapacityReservation",
  "TechnicalReport",
];

const PROTECTED_COLUMNS = {
  MonitoringRecoveryReview: ["executionId", "operationId", "monitoringId", "websiteId", "workspaceId"],
  Monitoring: ["id", "currentExecutionId"],
  MonitoringExecution: ["id", "monitoringId", "workspaceId", "usageOperationId"],
  TechnicalReport: ["websiteId", "workspaceId"],
  WebsiteCapacityReservation: [
    "id",
    "workspaceId",
    "domain",
    "purpose",
    "status",
    "idempotencyKey",
    "technicalReportId",
    "visibilityOperationId",
    "websiteId",
  ],
};

const foreignKeyByName = new Map(FOREIGN_KEYS.map((item) => [item.name, item]));
const triggerByName = new Map(TRIGGERS.map((item) => [item.name, item]));

function stripComments(sql) {
  return String(sql || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ");
}

function identifiers(list) {
  return String(list || "")
    .split(",")
    .map((item) => item.replace(/["\s]/g, ""))
    .filter(Boolean);
}

function sameList(left, right) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function action(clause, kind) {
  const match = String(clause || "").match(new RegExp(`\\bON\\s+${kind}\\s+(RESTRICT|CASCADE|SET\\s+NULL|SET\\s+DEFAULT|NO\\s+ACTION)`, "i"));
  return match ? match[1].replace(/\s+/g, " ").toUpperCase() : "";
}

function reviewForeignKeyDefinition(name, body) {
  const expected = foreignKeyByName.get(name);
  const violations = [];
  const match = String(body).match(/FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\(([^)]*)\)([\s\S]*)$/i);
  if (!match) {
    violations.push(`${name} is not an exact ownership foreign key`);
    return violations;
  }
  const columns = identifiers(match[1]);
  const referencedTable = match[2];
  const referencedColumns = identifiers(match[3]);
  const clause = match[4];
  if (!sameList(columns, expected.columns) || referencedTable !== expected.referencedTable || !sameList(referencedColumns, expected.referencedColumns)) {
    violations.push(`${name} no longer has its protected composite columns`);
  }
  const onUpdate = action(clause, "UPDATE");
  const onDelete = action(clause, "DELETE");
  if (onUpdate !== expected.onUpdate || onDelete !== expected.onDelete) {
    violations.push(`${name} referential action changed from ON UPDATE ${expected.onUpdate} ON DELETE ${expected.onDelete}`);
  }
  return violations;
}

function constraintBodies(sql) {
  const bodies = [];
  const pattern = /\b(?:ADD|CREATE)\s+CONSTRAINT\s+"([^"]+)"([\s\S]*?)(?=\b(?:ADD|CREATE)\s+CONSTRAINT\b|;|$)/gi;
  for (const match of sql.matchAll(pattern)) bodies.push([match[1], match[2]]);
  return bodies;
}

export function reviewMigrationSql(sql) {
  const source = stripComments(sql);
  const violations = [];
  for (const match of source.matchAll(/\bDROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?"([^"]+)"/gi)) {
    if (foreignKeyByName.has(match[1]) || CHECKS.some((item) => item.name === match[1])) {
      violations.push(`DROP CONSTRAINT ${match[1]}`);
    }
  }
  for (const match of source.matchAll(/\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?"([^"]+)"/gi)) {
    if (match[1] === PARTIAL_INDEX || VISIBILITY_UNIQUE_INDEXES.includes(match[1]) || CAPACITY_INDEXES.includes(match[1])) {
      violations.push(`DROP INDEX ${match[1]}`);
    }
  }
  for (const match of source.matchAll(/\bDROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?"([^"]+)"/gi)) {
    if (triggerByName.has(match[1])) violations.push(`DROP TRIGGER ${match[1]}`);
  }
  for (const match of source.matchAll(/\bDROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
    if (match[1] === "reject_visibility_billing_evidence_replacement") {
      violations.push(`DROP FUNCTION ${match[1]}`);
    }
  }
  for (const match of source.matchAll(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"([^"]+)"/gi)) {
    if (PROTECTED_TABLES.includes(match[1])) violations.push(`DROP TABLE ${match[1]}`);
  }
  if (/\bDISABLE\s+TRIGGER\b/i.test(source)) violations.push("DISABLE TRIGGER");
  for (const match of source.matchAll(/\bRENAME\s+CONSTRAINT\s+"([^"]+)"/gi)) {
    if (foreignKeyByName.has(match[1]) || CHECKS.some((item) => item.name === match[1])) {
      violations.push(`RENAME CONSTRAINT ${match[1]}`);
    }
  }
  for (const match of source.matchAll(/\bALTER\s+TABLE\s+"([^"]+)"([\s\S]*?);/gi)) {
    const table = match[1];
    const columns = PROTECTED_COLUMNS[table] || [];
    for (const column of match[2].matchAll(/\bDROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?"([^"]+)"/gi)) {
      if (columns.includes(column[1])) violations.push(`DROP COLUMN ${table}.${column[1]}`);
    }
    for (const column of match[2].matchAll(/\bALTER\s+COLUMN\s+"([^"]+)"\s+DROP\s+NOT\s+NULL/gi)) {
      if (table !== APPROVED_DROP_NOT_NULL.table || column[1] !== APPROVED_DROP_NOT_NULL.column) {
        violations.push(`DROP NOT NULL ${table}.${column[1]}`);
      }
    }
  }
  for (const [name, body] of constraintBodies(source)) {
    if (foreignKeyByName.has(name)) violations.push(...reviewForeignKeyDefinition(name, body));
  }
  const indexMatch = source.match(new RegExp(`CREATE\\s+UNIQUE\\s+INDEX\\s+"${PARTIAL_INDEX}"([\\s\\S]*?);`, "i"));
  if (indexMatch && UNRESOLVED_PHASES.some((phase) => !indexMatch[1].includes(`'${phase}'`))) {
    violations.push(`${PARTIAL_INDEX} no longer covers every unresolved phase`);
  }
  const visibilityIndex = source.match(new RegExp(`CREATE\\s+UNIQUE\\s+INDEX\\s+"${VISIBILITY_PARTIAL_INDEX}"([\\s\\S]*?);`, "i"));
  if (visibilityIndex && (!/workspaceId/i.test(visibilityIndex[1]) || !/"?purpose"?\s*=\s*'visibility'/i.test(visibilityIndex[1]) || !/"?status"?\s*=\s*'reserved'/i.test(visibilityIndex[1]))) {
    violations.push(`${VISIBILITY_PARTIAL_INDEX} no longer covers one unresolved visibility operation per workspace`);
  }
  const reportKey = source.match(/CREATE\s+UNIQUE\s+INDEX\s+"WebsiteCapacityReservation_report_key"([\s\S]*?);/i);
  if (reportKey && (!/technicalReportId/i.test(reportKey[1]) || !/\bWHERE\b/i.test(reportKey[1]) || !/IS\s+NOT\s+NULL/i.test(reportKey[1]))) {
    violations.push("WebsiteCapacityReservation_report_key is missing its partial unique predicate");
  }
  const operationKey = source.match(/CREATE\s+UNIQUE\s+INDEX\s+"WebsiteCapacityReservation_operation_key"([\s\S]*?);/i);
  if (operationKey && (!/visibilityOperationId/i.test(operationKey[1]) || !/\bWHERE\b/i.test(operationKey[1]) || !/IS\s+NOT\s+NULL/i.test(operationKey[1]))) {
    violations.push("WebsiteCapacityReservation_operation_key is missing its partial unique predicate");
  }
  const occupancy = source.match(/CREATE\s+INDEX\s+"WebsiteCapacityReservation_occupancy_idx"([\s\S]*?);/i);
  if (occupancy && (!/workspaceId/i.test(occupancy[1]) || !/status/i.test(occupancy[1]) || !/domain/i.test(occupancy[1])
    || !/'reserved'/i.test(occupancy[1]) || !/'held'/i.test(occupancy[1]) || !/\bWHERE\b/i.test(occupancy[1]))) {
    violations.push("WebsiteCapacityReservation_occupancy_idx no longer covers reserved and held occupancy");
  }
  return violations;
}

export function schemaCatalogOptions(expectedMigrations) {
  if (expectedMigrations !== 23 && expectedMigrations !== 24 && expectedMigrations !== 25 && expectedMigrations !== 26) {
    const error = new Error("Rejected schema version.");
    error.code = "RC1_SCHEMA_VERSION_REJECTED";
    throw error;
  }
  return {
    requireVisibilitySettlement: expectedMigrations >= 23,
    requireTechnicalReports: expectedMigrations >= 24,
    requireCapacityReservations: expectedMigrations >= 25,
  };
}

function normalizeDefinition(definition) {
  return String(definition || "").replace(/"/g, "").replace(/\s+/g, " ").trim();
}

// pg_get_constraintdef rewrites BETWEEN as >= / <= pairs, IN lists as
// = ANY (ARRAY[...]), NOT LIKE as !~~, and drops the space before a jsonpath
// filter. Map those canonical forms back so the fragment checks compare the
// same predicates. Migration SQL is unchanged.
function canonicalizeCheckDefinition(definition) {
  let value = normalizeDefinition(definition);
  value = value.replace(/::"?\w+"?/g, "");
  value = value.replace(/!~~/g, "NOT LIKE");
  value = value.replace(
    /(\w+) = ANY \(ARRAY\[([^\]]+)\]\)/g,
    (_match, column, items) => `${column} IN (${items})`,
  );
  value = value.replace(
    /\(char_length\((\w+)\) >= (\d+)\) AND \(char_length\(\1\) <= (\d+)\)/g,
    "char_length($1) BETWEEN $2 AND $3",
  );
  value = value.replace(
    /\((\w+) >= (\d+)\) AND \(\1 <= (\d+)\)/g,
    "$1 BETWEEN $2 AND $3",
  );
  value = value.replace(/\[\*\]\?\(/g, "[*] ? (");
  return value;
}

function triggerMatches(expected, definition) {
  const normalized = normalizeDefinition(definition).toUpperCase();
  if (!new RegExp(`\\bON\\s+(?:\\w+\\.)?${expected.table.toUpperCase()}\\b`).test(normalized)) return false;
  if (!normalized.includes(expected.functionName.toUpperCase())) return false;
  if (expected.timing === "BEFORE UPDATE OR DELETE") {
    return /BEFORE (?:UPDATE OR DELETE|DELETE OR UPDATE)\b/.test(normalized);
  }
  return normalized.includes(expected.timing);
}

function definitionHasAction(definition, expected) {
  const normalized = normalizeDefinition(definition).toUpperCase();
  return normalized.includes(`ON UPDATE ${expected.onUpdate}`) && normalized.includes(`ON DELETE ${expected.onDelete}`);
}

export async function verifyProtectionCatalog(db, {
  requireVisibilitySettlement = true,
  requireTechnicalReports = false,
  requireCapacityReservations = false,
} = {}) {
  const constraints = await db.$queryRaw`
    SELECT c.conname AS name,
           r.relname AS table_name,
           c.contype AS type,
           pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
      AND r.relname IN (
        'MonitoringRecoveryReview',
        'Monitoring',
        'MonitoringExecution',
        'VisibilityRecoveryGrantAudit',
        'VisibilityUsageOperation',
        'TechnicalReport',
        'WebsiteCapacityReservation'
      )
  `;
  const indexes = await db.$queryRaw`
    SELECT ic.relname AS name,
           pg_get_indexdef(i.indexrelid) AS definition,
           i.indisunique AS unique,
           i.indisvalid AS valid
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND (ic.relname = ${PARTIAL_INDEX} OR ic.relname = ${VISIBILITY_PARTIAL_INDEX}
        OR ic.relname IN (
          'TechnicalReport_workspace_key',
          'TechnicalReport_workspaceId_createdAt_idx',
          'TechnicalReport_websiteId_createdAt_idx',
          'WebsiteCapacityReservation_workspace_purpose_key',
          'WebsiteCapacityReservation_id_workspaceId_key',
          'WebsiteCapacityReservation_report_key',
          'WebsiteCapacityReservation_operation_key',
          'WebsiteCapacityReservation_occupancy_idx',
          'WebsiteCapacityReservation_workspace_created_idx'
        ))
  `;
  const triggers = await db.$queryRaw`
    SELECT t.tgname AS name,
           t.tgenabled::text AS enabled,
           pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t
    JOIN pg_class r ON r.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public'
      AND NOT t.tgisinternal
      AND t.tgname IN (
        'MonitoringRecoveryReview_workspace',
        'MonitoringRecoveryReview_immutable',
        'MonitoringRecoveryReview_no_truncate',
        'VisibilityRecoveryGrantAudit_immutable',
        'VisibilityUsageOperation_billing_evidence'
      )
  `;
  const columns = (requireTechnicalReports || requireCapacityReservations)
    ? await db.$queryRaw`
      SELECT r.relname AS table_name,
             a.attname AS name,
             a.attnotnull AS not_null
      FROM pg_attribute a
      JOIN pg_class r ON r.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public'
        AND r.relname IN ('TechnicalReport', 'WebsiteCapacityReservation')
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attname IN (
          'websiteId',
          'id',
          'workspaceId',
          'domain',
          'sourceUrl',
          'purpose',
          'status',
          'idempotencyKey',
          'requestFingerprint',
          'createdAt',
          'updatedAt',
          'technicalReportId',
          'visibilityOperationId',
          'leaseExpiresAt'
        )
    `
    : [];
  const violations = [];
  const foreignKeys = (requireVisibilitySettlement
    ? FOREIGN_KEYS
    : FOREIGN_KEYS.filter((item) => !item.name.startsWith("VisibilityUsageOperation_")))
    .filter((item) => requireTechnicalReports || !item.name.startsWith("TechnicalReport_"))
    .filter((item) => requireCapacityReservations || !item.name.startsWith("WebsiteCapacityReservation_"));
  const checks = (requireVisibilitySettlement
    ? CHECKS
    : CHECKS.filter((item) => !item.name.startsWith("VisibilityUsageOperation_")))
    .filter((item) => requireTechnicalReports || !item.name.startsWith("TechnicalReport_"))
    .filter((item) => requireCapacityReservations || !item.name.startsWith("WebsiteCapacityReservation_"))
    .filter((item) => requireCapacityReservations || item.name !== "TechnicalReport_website_required_when_completed");
  const triggersExpected = requireVisibilitySettlement
    ? TRIGGERS
    : TRIGGERS.filter((item) => item.name !== "VisibilityUsageOperation_billing_evidence");
  const byName = new Map(constraints.map((item) => [item.name, item]));
  for (const expected of foreignKeys) {
    const found = byName.get(expected.name);
    const definition = normalizeDefinition(found?.definition);
    if (!found || !definition.includes(`FOREIGN KEY (${expected.columns.join(", ")})`)
      || !definition.includes(`REFERENCES ${expected.referencedTable}(${expected.referencedColumns.join(", ")})`)
      || !definitionHasAction(definition, expected)) {
      violations.push(`catalog foreign key ${expected.name} does not match its installed ownership`);
    }
  }
  for (const expected of checks) {
    const definition = canonicalizeCheckDefinition(byName.get(expected.name)?.definition);
    if (!definition.startsWith("CHECK") || expected.fragments.some((fragment) => !definition.includes(fragment))) {
      violations.push(`catalog check ${expected.name} is missing or weaker`);
    }
  }
  const index = indexes.find((item) => item.name === PARTIAL_INDEX);
  const visibilityIndex = indexes.find((item) => item.name === VISIBILITY_PARTIAL_INDEX);
  const visibilityDefinition = normalizeDefinition(visibilityIndex?.definition);
  if (requireVisibilitySettlement && (!visibilityIndex || visibilityIndex.unique !== true || visibilityIndex.valid !== true
    || !visibilityDefinition.includes("workspaceId")
    || !visibilityDefinition.includes("visibility")
    || !visibilityDefinition.includes("reserved"))) {
    violations.push(`catalog index ${VISIBILITY_PARTIAL_INDEX} is missing or weaker`);
  }
  const indexDefinition = normalizeDefinition(index?.definition);
  if (!index || index.unique !== true || index.valid !== true
    || !indexDefinition.includes("UNIQUE INDEX")
    || !indexDefinition.includes("monitoringId")
    || UNRESOLVED_PHASES.some((phase) => !indexDefinition.includes(phase))) {
    violations.push(`catalog index ${PARTIAL_INDEX} is missing or weaker`);
  }
  if (requireTechnicalReports) {
    const reportIndex = indexes.find((item) => item.name === "TechnicalReport_workspace_key");
    const reportDefinition = normalizeDefinition(reportIndex?.definition);
    if (!reportIndex || reportIndex.unique !== true || reportIndex.valid !== true
      || !reportDefinition.includes("UNIQUE INDEX")
      || !reportDefinition.includes("workspaceId") || !reportDefinition.includes("idempotencyKey")) {
      violations.push("catalog index TechnicalReport_workspace_key is missing or weaker");
    }
    for (const expected of [
      ["TechnicalReport_workspaceId_createdAt_idx", "workspaceId", "createdAt"],
      ["TechnicalReport_websiteId_createdAt_idx", "websiteId", "createdAt"],
    ]) {
      const history = indexes.find((item) => item.name === expected[0]);
      const definition = normalizeDefinition(history?.definition);
      if (!history || history.valid !== true || !definition.includes(expected[1]) || !definition.includes(expected[2])) {
        violations.push(`catalog index ${expected[0]} is missing or weaker`);
      }
    }
    const websiteId = columns.find((item) => item.table_name === "TechnicalReport" && item.name === "websiteId");
    if (!websiteId) {
      violations.push("catalog column TechnicalReport.websiteId is missing");
    } else if (requireCapacityReservations) {
      if (websiteId.not_null === true) {
        violations.push("catalog column TechnicalReport.websiteId must be nullable after migration 25");
      }
    } else if (websiteId.not_null !== true) {
      violations.push("catalog column TechnicalReport.websiteId must remain NOT NULL on schema-24");
    }
  }
  if (requireCapacityReservations) {
    const requiredCapacity = [
      ["WebsiteCapacityReservation_workspace_purpose_key", ["workspaceId", "purpose", "idempotencyKey"], true],
      ["WebsiteCapacityReservation_id_workspaceId_key", ["id", "workspaceId"], true],
      ["WebsiteCapacityReservation_report_key", ["technicalReportId", "WHERE", "IS NOT NULL"], true],
      ["WebsiteCapacityReservation_operation_key", ["visibilityOperationId", "WHERE", "IS NOT NULL"], true],
      ["WebsiteCapacityReservation_occupancy_idx", ["workspaceId", "status", "domain", "reserved", "held", "WHERE"], false],
      ["WebsiteCapacityReservation_workspace_created_idx", ["workspaceId", "createdAt"], false],
    ];
    for (const [name, fragments, unique] of requiredCapacity) {
      const found = indexes.find((item) => item.name === name);
      const definition = normalizeDefinition(found?.definition);
      if (!found || found.valid !== true || found.unique !== unique
        || fragments.some((fragment) => !definition.includes(fragment))) {
        violations.push(`catalog index ${name} is missing or weaker`);
      }
    }
    for (const name of CAPACITY_REQUIRED_COLUMNS) {
      const found = columns.find((item) => item.table_name === "WebsiteCapacityReservation" && item.name === name);
      if (!found || found.not_null !== true) {
        violations.push(`catalog column WebsiteCapacityReservation.${name} must be NOT NULL`);
      }
    }
    for (const name of CAPACITY_NULLABLE_COLUMNS) {
      const found = columns.find((item) => item.table_name === "WebsiteCapacityReservation" && item.name === name);
      if (!found || found.not_null === true) {
        violations.push(`catalog column WebsiteCapacityReservation.${name} must be nullable`);
      }
    }
  }
  const triggerRows = new Map(triggers.map((item) => [item.name, item]));
  for (const expected of triggersExpected) {
    const found = triggerRows.get(expected.name);
    if (!found || found.enabled !== "O" || !triggerMatches(expected, found.definition)) {
      violations.push(`catalog trigger ${expected.name} is missing or disabled`);
    }
  }
  if (violations.length > 0) {
    const error = new Error(violations.join("\n"));
    error.violations = violations;
    throw error;
  }
  return {
    foreignKeys: foreignKeys.map((item) => ({ name: item.name, definition: byName.get(item.name).definition })),
    checks: checks.map((item) => ({ name: item.name, definition: byName.get(item.name).definition })),
    index: { name: index.name, definition: index.definition },
    triggers: triggersExpected.map((item) => ({ name: item.name, enabled: triggerRows.get(item.name).enabled, definition: triggerRows.get(item.name).definition })),
  };
}

export const protectionInventory = {
  foreignKeys: FOREIGN_KEYS,
  checks: CHECKS,
  triggers: TRIGGERS,
  partialIndex: PARTIAL_INDEX,
  unresolvedPhases: UNRESOLVED_PHASES,
  capacityIndexes: CAPACITY_INDEXES,
  approvedDropNotNull: APPROVED_DROP_NOT_NULL,
};
