/**
 * In-memory visibility ledger for mocked paid-path tests.
 * Production reservation still runs through the injected functions.
 */
export function applyVisibilityProviderStart(state, sql, values) {
  const text = Array.isArray(sql) ? sql.join(" ") : String(sql || "");
  if (!text.includes("providerStartedAt")) return null;
  const [stamp, , operationId, workspaceId, fingerprint] = values;
  const row = (state.operations || []).find((item) => item.id === operationId && item.workspaceId === workspaceId);
  if (!row || row.purpose !== "visibility" || row.status !== "reserved" || row.requestFingerprint !== fingerprint || row.providerStartedAt || row.auditId) return 0;
  row.providerStartedAt = stamp;
  return 1;
}

export function attachVisibilityLedger(db) {
  db.state.operations = db.state.operations || [];
  db.visibilityUsageOperation = {
    async findUnique({ where }) {
      return db.state.operations.find((row) => row.id === where.id) || null;
    },
    async updateMany({ where, data }) {
      const row = db.state.operations.find((item) => item.id === where.id);
      if (!row) return { count: 0 };
      if (where.workspaceId && row.workspaceId !== where.workspaceId) return { count: 0 };
      if (where.purpose && row.purpose !== where.purpose) return { count: 0 };
      if (where.status && row.status !== where.status) return { count: 0 };
      if (where.requestFingerprint && row.requestFingerprint !== where.requestFingerprint) return { count: 0 };
      if (where.providerStartedAt === null && row.providerStartedAt) return { count: 0 };
      if (where.auditId === null && row.auditId) return { count: 0 };
      if (where.NOT?.providerStartedAt === null && !row.providerStartedAt) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };
  return db;
}

function periodFor(prisma, workspaceId) {
  prisma.state.usagePeriods = prisma.state.usagePeriods || [];
  let period = prisma.state.usagePeriods.find((item) => item.workspaceId === workspaceId);
  if (!period) {
    period = { workspaceId, aiTests: 0, aiTestsReserved: 0, audits: 0, monitoringRuns: 0 };
    prisma.state.usagePeriods.push(period);
  }
  return period;
}

export function visibilityLedgerDeps() {
  return {
    async reserveVisibilityOperation(prisma, args) {
      prisma.state.operations = prisma.state.operations || [];
      const existing = prisma.state.operations.find((row) => row.id === args.operationId);
      if (existing) {
        if (existing.requestFingerprint !== args.requestFingerprint || existing.workspaceId !== args.workspaceId) {
          return { status: "conflict" };
        }
        return { status: existing.status === "reserved" ? "reserved" : existing.status };
      }
      const open = prisma.state.operations.find((row) => row.workspaceId === args.workspaceId && row.purpose === "visibility" && row.status === "reserved");
      if (open) return { status: "workspace_busy" };
      const period = periodFor(prisma, args.workspaceId);
      const limit = args.limit;
      const used = (period.aiTests || 0) + (period.aiTestsReserved || 0);
      if (limit != null && limit !== -1 && used + args.aiTests > limit) {
        return { status: "insufficient_allowance", used: period.aiTests || 0, limit };
      }
      period.aiTestsReserved = (period.aiTestsReserved || 0) + args.aiTests;
      prisma.state.operations.push({
        id: args.operationId,
        workspaceId: args.workspaceId,
        purpose: "visibility",
        status: "reserved",
        reservedAiTests: args.aiTests,
        requestFingerprint: args.requestFingerprint,
        providerStartedAt: null,
        auditId: null,
        websiteId: null,
        actualAiTests: null,
      });
      return { status: "reserved" };
    },
    async settleVisibilityOperation(prisma, args) {
      const row = (prisma.state.operations || []).find((item) => item.id === args.operationId);
      if (!row || row.workspaceId !== args.workspaceId) return { status: "not_found" };
      if (row.purpose === "monitoring") return { status: "monitoring_owned" };
      if (args.actualAiTests > row.reservedAiTests) return { status: "invalid_amount" };
      if (row.status === "committed") {
        return row.actualAiTests === args.actualAiTests ? { status: "already_committed" } : { status: "amount_conflict" };
      }
      if (row.status !== "reserved") return { status: "already_released" };
      const period = periodFor(prisma, args.workspaceId);
      period.aiTestsReserved = (period.aiTestsReserved || 0) - row.reservedAiTests;
      period.aiTests = (period.aiTests || 0) + args.actualAiTests;
      period.audits = (period.audits || 0) + 1;
      row.status = "committed";
      row.actualAiTests = args.actualAiTests;
      return { status: "committed" };
    },
  };
}
