/**
 * In-memory visibility ledger for mocked paid-path tests.
 * Production reservation still runs through the injected functions.
 */
import { parseUtcTimestamp } from "../db/utc-timestamp.js";

function sqlText(strings) {
  return (Array.isArray(strings) ? strings.join(" ") : String(strings || "")).replace(/\s+/g, " ").trim();
}

function occupiedDomains(state, workspaceId) {
  const domains = new Set();
  for (const row of state.websites || []) {
    if (row.workspaceId === workspaceId) domains.add(String(row.domain).toLowerCase());
  }
  for (const row of state.reservations || []) {
    if (row.workspaceId === workspaceId && (row.status === "reserved" || row.status === "held")) {
      domains.add(row.domain);
    }
  }
  return [...domains];
}

function periodsOf(state) {
  state.usagePeriods = state.usagePeriods || state.periods || [];
  return state.usagePeriods;
}

export function applyVisibilityProviderStart(state, sql, values) {
  const text = Array.isArray(sql) ? sql.join(" ") : String(sql || "");
  if (!text.includes("providerStartedAt")) return null;
  const [stamp, , operationId, workspaceId, fingerprint] = values;
  const row = (state.operations || []).find((item) => item.id === operationId && item.workspaceId === workspaceId);
  if (!row || row.purpose !== "visibility" || row.status !== "reserved" || row.requestFingerprint !== fingerprint || row.providerStartedAt || row.auditId) return 0;
  row.providerStartedAt = stamp;
  return 1;
}

export function applyVisibilityCapacityQuery(state, strings, values) {
  const text = sqlText(strings);
  if (text.includes("pg_advisory_xact_lock")) return [{ lockResult: "1" }];
  if (text.includes('FROM "Subscription"')) {
    const row = (state.subscriptions || []).find((item) => item.workspaceId === values[0]);
    return row ? [{ ...row }] : [];
  }
  if (text.includes("UNION") && text.includes("WebsiteCapacityReservation")) {
    const domains = occupiedDomains(state, values[0]);
    if (text.includes("count(*)")) return [{ occupied: domains.length }];
    return domains.map((domain) => ({ domain }));
  }
  if (text.includes("THEN 'active'") && text.includes("leaseExpiresAt")) {
    const now = values[0] instanceof Date ? values[0] : parseUtcTimestamp(values[0]);
    const row = (state.reservations || []).find((item) => (
      item.workspaceId === values[1] && item.visibilityOperationId === values[2]
      && item.purpose === "visibility" && item.status === "reserved"
    ));
    if (!row) return [];
    if (!row.leaseExpiresAt) return [{ lease: "unreadable" }];
    return [{ lease: new Date(row.leaseExpiresAt).getTime() > now.getTime() ? "active" : "expired" }];
  }
  if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes("'reserved'") && text.includes("leaseExpiresAt") && !text.includes("UPDATE")) {
    const workspaceId = values[0];
    const now = values[1] instanceof Date ? values[1] : parseUtcTimestamp(values[1]);
    const take = Number(values[2]) || 20;
    const nowMs = now.getTime();
    return (state.reservations || []).filter((item) => (
      item.workspaceId === workspaceId
      && item.purpose === "visibility"
      && item.status === "reserved"
      && item.leaseExpiresAt
      && new Date(item.leaseExpiresAt).getTime() <= nowMs
    )).sort((a, b) => new Date(a.leaseExpiresAt).getTime() - new Date(b.leaseExpiresAt).getTime() || String(a.id).localeCompare(String(b.id)))
      .slice(0, take)
      .map((item) => ({ ...item }));
  }
  if (text.includes('FROM "TechnicalReport"') && text.includes("'pending'") && text.includes("leaseExpiresAt")) {
    const reports = state.reports || state.technicalReports || [];
    const workspaceScoped = text.includes('"workspaceId" =');
    const workspaceId = workspaceScoped ? values[0] : null;
    const rawNow = workspaceScoped ? values[1] : values[0];
    const take = Number(workspaceScoped ? values[2] : values[1]) || 20;
    const nowMs = (rawNow instanceof Date ? rawNow : parseUtcTimestamp(rawNow)).getTime();
    return reports.filter((item) => (
      item.status === "pending"
      && item.leaseExpiresAt
      && new Date(item.leaseExpiresAt).getTime() <= nowMs
      && (!workspaceId || item.workspaceId === workspaceId)
    )).slice(0, take).map((item) => ({ ...item }));
  }
  if (text.includes('INSERT INTO "WebsiteCapacityReservation"')) {
    const [
      id, workspaceId, domain, sourceUrl, purpose, idempotencyKey, requestFingerprint,
      technicalReportId, visibilityOperationId, leaseExpiresAt,
    ] = values;
    state.reservations = state.reservations || [];
    const row = {
      id, workspaceId, domain, sourceUrl, purpose, status: "reserved",
      idempotencyKey, requestFingerprint, technicalReportId, visibilityOperationId,
      websiteId: null, leaseExpiresAt,
    };
    state.reservations.push(row);
    return [{ ...row }];
  }
  if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'held'`)) {
    const [, workspaceId, visibilityOperationId, fingerprint] = values;
    const row = (state.reservations || []).find((item) => (
      item.workspaceId === workspaceId && item.visibilityOperationId === visibilityOperationId
      && item.requestFingerprint === fingerprint && item.status === "reserved" && item.websiteId == null
    ));
    if (!row) return [];
    row.status = "held";
    row.leaseExpiresAt = null;
    return [{ ...row }];
  }
  if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'released'`)) {
    const [, workspaceId, visibilityOperationId, fingerprint] = values;
    const row = (state.reservations || []).find((item) => (
      item.workspaceId === workspaceId && item.visibilityOperationId === visibilityOperationId
      && item.requestFingerprint === fingerprint && item.status === "reserved"
    ));
    if (!row) return [];
    row.status = "released";
    row.websiteId = null;
    row.leaseExpiresAt = null;
    return [{ ...row }];
  }
  if (text.includes('UPDATE "WebsiteCapacityReservation"') && text.includes(`SET "status" = 'materialized'`)) {
    const [websiteId, , workspaceId, visibilityOperationId, fingerprint, domain] = values;
    const row = (state.reservations || []).find((item) => (
      item.workspaceId === workspaceId && item.visibilityOperationId === visibilityOperationId
      && item.requestFingerprint === fingerprint && item.domain === domain
      && item.status === "held" && item.websiteId == null
    ));
    if (!row) return [];
    row.status = "materialized";
    row.websiteId = websiteId;
    row.leaseExpiresAt = null;
    return [{ ...row }];
  }
  if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes('"idempotencyKey" =')) {
    const row = (state.reservations || []).find((item) => (
      item.workspaceId === values[0] && item.purpose === values[1] && item.idempotencyKey === values[2]
    ));
    return row ? [{ ...row }] : [];
  }
  if (text.includes('FROM "WebsiteCapacityReservation"') && text.includes('"visibilityOperationId" =')) {
    const row = (state.reservations || []).find((item) => (
      item.workspaceId === values[0] && item.visibilityOperationId === values[1] && item.purpose === "visibility"
    ));
    return row ? [{ ...row }] : [];
  }
  if (text.includes('FROM "VisibilityUsageOperation"') || text.includes("FROM VisibilityUsageOperation")) {
    const id = values[0];
    const workspaceId = values[1];
    return (state.operations || []).filter((row) => row.id === id && (!workspaceId || row.workspaceId === workspaceId)).map((row) => ({ ...row }));
  }
  if (text.includes("_prisma_migrations")) {
    const name = values[0];
    return (state.migrations || []).filter((item) => (
      item.migration_name === name && item.finished_at && !item.rolled_back_at
    )).map((item) => ({ finished_at: item.finished_at }));
  }
  if (text.includes("to_regclass")) {
    if (state.reservationCatalog === false) return [{ name: null }];
    if (state.reservationCatalog === true) return [{ name: "WebsiteCapacityReservation" }];
    return [{ name: null }];
  }
  return undefined;
}

export function applyVisibilityCapacityExecute(state, strings, values) {
  const text = sqlText(strings);
  if (text.includes('INSERT INTO "UsagePeriod"') || text.includes("INSERT INTO UsagePeriod")) {
    const [id, workspaceId, periodStart] = values;
    const periods = periodsOf(state);
    if (!periods.some((row) => row.workspaceId === workspaceId)) {
      let start = periodStart;
      try {
        start = parseUtcTimestamp(periodStart);
      } catch {
        start = periodStart instanceof Date ? periodStart : new Date(periodStart);
      }
      periods.push({
        id: String(id).includes(":") ? id : `${id}:period`,
        workspaceId,
        periodStart: start,
        aiTests: 0,
        aiTestsReserved: 0,
        audits: 0,
        monitoringRuns: 0,
      });
    }
    return 1;
  }
  return undefined;
}

function asCapacityTransaction(db) {
  const inner = Object.create(db);
  Object.defineProperty(inner, "$transaction", { value: undefined, configurable: true });
  return inner;
}

export function attachVisibilityLedger(db) {
  db.state.operations = db.state.operations || [];
  db.state.reservations = db.state.reservations || [];
  db.state.usagePeriods = db.state.usagePeriods || [];
  db.state.websites = db.state.websites || [];
  db.state.subscriptions = db.state.subscriptions || [];

  const originalQuery = typeof db.$queryRaw === "function" ? db.$queryRaw.bind(db) : null;
  const originalExecute = typeof db.$executeRaw === "function" ? db.$executeRaw.bind(db) : null;

  db.$queryRaw = async function queryRaw(strings, ...values) {
    const handled = applyVisibilityCapacityQuery(db.state, strings, values);
    if (handled !== undefined) return handled;
    if (originalQuery) return originalQuery(strings, ...values);
    return [];
  };

  db.$executeRaw = async function executeRaw(strings, ...values) {
    const started = applyVisibilityProviderStart(db.state, strings, values);
    if (started != null) return started;
    const handled = applyVisibilityCapacityExecute(db.state, strings, values);
    if (handled !== undefined) return handled;
    if (originalExecute) return originalExecute(strings, ...values);
    throw new Error(`unexpected sql: ${sqlText(strings)}`);
  };

  db.visibilityUsageOperation = {
    async findUnique({ where }) {
      return db.state.operations.find((row) => row.id === where.id) || null;
    },
    async create({ data }) {
      if (db.state.operations.some((row) => row.workspaceId === data.workspaceId && row.purpose === "visibility" && row.status === "reserved" && data.purpose === "visibility" && data.status === "reserved")) {
        const error = new Error("duplicate unresolved visibility operation");
        error.code = "P2002";
        error.meta = { target: ["workspaceId"] };
        throw error;
      }
      db.state.operations.push({
        providerStartedAt: null,
        auditId: null,
        websiteId: null,
        actualAiTests: null,
        billableAiTests: null,
        ...data,
      });
      return db.state.operations.at(-1);
    },
    async update({ where, data }) {
      const row = db.state.operations.find((item) => item.id === where.id);
      Object.assign(row, data);
      return row;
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
      if (where.billableAiTests === null && row.billableAiTests != null) return { count: 0 };
      if (where.NOT?.providerStartedAt === null && !row.providerStartedAt) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };

  const origPeriod = db.usagePeriod || {};
  db.usagePeriod = {
    upsert: origPeriod.upsert ? origPeriod.upsert.bind(origPeriod) : undefined,
    update: origPeriod.update ? origPeriod.update.bind(origPeriod) : undefined,
    async findUnique({ where }) {
      const periods = periodsOf(db.state);
      if (where?.workspaceId_periodStart) {
        const key = where.workspaceId_periodStart;
        const exact = periods.find((item) => item.workspaceId === key.workspaceId
          && item.periodStart
          && new Date(item.periodStart).getTime() === new Date(key.periodStart).getTime());
        return exact || periods.find((item) => item.workspaceId === key.workspaceId) || null;
      }
      if (typeof origPeriod.findUnique === "function") return origPeriod.findUnique({ where });
      if (where.id) return periods.find((item) => item.id === where.id) || null;
      return null;
    },
    async findUniqueOrThrow(args) {
      const row = await this.findUnique(args);
      if (!row) throw new Error("period missing");
      return row;
    },
  };

  const originalTx = typeof db.$transaction === "function" ? db.$transaction.bind(db) : null;
  let chain = Promise.resolve();
  db.$transaction = async (fn) => {
    const run = chain.then(async () => {
      const snapshot = structuredClone(db.state);
      try {
        if (originalTx) return await originalTx(async () => fn(asCapacityTransaction(db)));
        return await fn(asCapacityTransaction(db));
      } catch (error) {
        for (const key of Object.keys(db.state)) delete db.state[key];
        Object.assign(db.state, snapshot);
        throw error;
      }
    });
    chain = run.then(() => {}, () => {});
    return run;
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
