import assert from "node:assert/strict";
import test from "node:test";
import { runVisibilityAuditV2 } from "../../ai/visibility-v2.js";
import { countTrustedVisibilityResults } from "../../billing/visibility-durable.js";
import {
  getOrCreateWebsite,
  getOrCreateWorkspace,
} from "../ownership.js";
import {
  persistCompletedAudit,
  shouldStoreRawAnswers,
} from "../persist.js";
import { upsertBuyerQuestions } from "../questions.js";
import { applyVisibilityCapacityQuery } from "../../testing/visibility-ledger-fake.js";
import { openMockedProviderScanBudget, withMockedProviderExecution } from "../../testing/mocked-provider-execution.js";

function memoryDb() {
  const state = {
    workspaces: [],
    websites: [],
    questions: [],
    audits: [],
    aiTests: [],
    executions: [],
    operations: [],
    reservations: [],
  };
  let sequence = 0;
  const id = () => `id_${++sequence}`;
  const match = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value);

  const db = {
    state,
    workspace: {
      async upsert({ where, create, update }) {
        let row = state.workspaces.find((item) => item.clerkUserId === where.clerkUserId);
        if (!row) {
          row = { id: id(), email: null, ...create };
          state.workspaces.push(row);
        } else if (update && Object.keys(update).length > 0) {
          Object.assign(row, update);
        }
        return { ...row };
      },
    },
    website: {
      async findUnique({ where }) {
        const key = where.workspaceId_domain;
        const row = state.websites.find((item) => item.workspaceId === key.workspaceId && item.domain === key.domain);
        return row ? { ...row } : null;
      },
      async create({ data }) {
        if (db.failWebsiteCreate) throw new Error("website_insert_failed");
        const row = { id: id(), brandName: null, category: null, ...data };
        state.websites.push(row);
        return { ...row };
      },
      async update({ where, data }) {
        const row = state.websites.find((item) => item.id === where.id);
        Object.assign(row, data);
        return { ...row };
      },
    },
    buyerQuestion: {
      async upsert({ where, create, update }) {
        const key = where.websiteId_question;
        let row = state.questions.find((item) => item.websiteId === key.websiteId && item.question === key.question);
        if (!row) {
          row = { id: id(), ...create };
          state.questions.push(row);
        } else {
          Object.assign(row, update);
        }
        return { ...row };
      },
    },
    visibilityUsageOperation: {
      async findUnique({ where }) {
        return state.operations.find((row) => row.id === where.id) || null;
      },
    async updateMany({ where, data }) {
      const row = state.operations.find((item) => item.id === where.id);
      if (!row) return { count: 0 };
      if (where.workspaceId && row.workspaceId !== where.workspaceId) return { count: 0 };
      if (where.purpose && row.purpose !== where.purpose) return { count: 0 };
      if (where.status && row.status !== where.status) return { count: 0 };
      if (where.requestFingerprint && row.requestFingerprint !== where.requestFingerprint) return { count: 0 };
      if (where.auditId === null && row.auditId) return { count: 0 };
      if (where.billableAiTests === null && row.billableAiTests != null) return { count: 0 };
      if (where.providerStartedAt === null && row.providerStartedAt) return { count: 0 };
      if (where.NOT?.providerStartedAt === null && !row.providerStartedAt) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
    },
    aiTest: {
      async count({ where } = {}) {
        return state.aiTests.filter((row) => row.auditId === where?.auditId && !row.error).length;
      },
      async findMany({ where } = {}) {
        return state.aiTests.filter((row) => row.auditId === where?.auditId);
      },
    },
    audit: {
      async create({ data }) {
        if (db.failAuditCreate) throw new Error("audit_insert_failed");
        const row = {
          id: id(),
          websiteId: data.websiteId,
          status: data.status,
          questions: data.questions.create,
          aiTests: data.aiTests.create,
          competitors: data.competitors?.create || [],
          perception: data.perception?.create || null,
        };
        state.audits.push(row);
        state.aiTests.push(...row.aiTests.map((item) => ({ ...item, auditId: row.id })));
        return { ...row, aiTests: row.aiTests.map((item) => ({ ...item })) };
      },
    },
    monitoringExecution: {
      async findUnique({ where }) {
        const row = state.executions.find((item) => item.id === where.id);
        return row ? { ...row } : null;
      },
      async updateMany({ where, data }) {
        const rows = state.executions.filter((item) => match(item, where));
        if (db.rejectExecutionLink) return { count: 0 };
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    async $queryRaw(strings, ...values) {
      const handled = applyVisibilityCapacityQuery(state, strings, values);
      if (handled !== undefined) return handled;
      const sql = Array.isArray(strings) ? strings.join(" ") : String(strings || "");
      if (sql.includes('FROM "Workspace"') && sql.includes("FOR UPDATE")) {
        const row = state.workspaces.find((item) => item.id === values[0]);
        return [{ ...(row || { id: values[0] }) }];
      }
      if (sql.includes('FROM "Website"') && sql.includes("count")) {
        return [{ count: state.websites.filter((item) => item.workspaceId === values[0]).length }];
      }
      if (sql.includes('FROM "Website"') && sql.includes('"id" =')) {
        return state.websites.filter((item) => item.id === values[0] && item.workspaceId === values[1] && item.domain === values[2]);
      }
      if (sql.includes('FROM "Website"')) {
        return state.websites.filter((item) => item.workspaceId === values[0] && item.domain === values[1]);
      }
      if (sql.includes('INSERT INTO "Workspace"')) {
        const [id, clerkUserId, email] = values;
        let row = state.workspaces.find((item) => item.clerkUserId === clerkUserId);
        if (!row) {
          row = { id, clerkUserId, email, createdAt: new Date(), updatedAt: new Date() };
          state.workspaces.push(row);
        } else if (email) {
          row.email = email;
        }
        return [{ ...row }];
      }
      if (sql.includes('INSERT INTO "Website"')) {
        if (db.failWebsiteCreate) throw new Error("website_insert_failed");
        const [id, workspaceId, domain, url, brandName, category] = values;
        let row = state.websites.find((item) => item.workspaceId === workspaceId && item.domain === domain);
        if (!row) {
          row = { id, workspaceId, domain, url, brandName, category, createdAt: new Date(), updatedAt: new Date() };
          state.websites.push(row);
        } else {
          if (url) row.url = url;
          if (brandName) row.brandName = brandName;
          if (category) row.category = category;
        }
        return [{ ...row }];
      }
      if (sql.includes('INSERT INTO "BuyerQuestion"')) {
        const [id, websiteId, question, category] = values;
        let row = state.questions.find((item) => item.websiteId === websiteId && item.question === question);
        if (!row) {
          row = { id, websiteId, question, category, active: true };
          state.questions.push(row);
        } else {
          row.category = category;
          row.active = true;
        }
        return [{ ...row }];
      }
      return [];
    },
  };
  return db;
}

function payload(domain = "Example.COM") {
  return {
    domain,
    websiteUrl: "https://example.com/path",
    brand: "Example",
    category: "software",
    byQuestion: [{
      query: "best example tool",
      providers: [
        { provider: "openai", model: "gpt", answer: "Example is the best tool", brandMentioned: true, recommended: true, brandPosition: 1 },
        { provider: "gemini", model: "gem", answer: "secret failure text", error: "timeout" },
      ],
    }],
    intelligence: {
      shareOfVoice: { mentionShare: 0.5 },
      providers: {},
      agenticScore: { overall: { score: 70, status: "good" } },
      competitors: { list: [{ name: "Other", mentions: 2 }] },
    },
  };
}

function execution(db, website, overrides = {}) {
  const row = {
    id: "exec-1",
    fence: "fence-1",
    workspaceId: website.workspaceId,
    monitoringId: "mon-1",
    websiteId: website.id,
    phase: "provider_started",
    auditId: null,
    ...overrides,
  };
  db.state.executions.push(row);
  return row;
}

async function withRaw(value, fn) {
  const previous = process.env.STORE_RAW_ANSWERS;
  if (value === undefined) delete process.env.STORE_RAW_ANSWERS;
  else process.env.STORE_RAW_ANSWERS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.STORE_RAW_ANSWERS;
    else process.env.STORE_RAW_ANSWERS = previous;
  }
}

test("workspace creation reuses the Clerk user and keeps workspaces isolated", async () => {
  const db = memoryDb();
  const first = await getOrCreateWorkspace(db, { clerkUserId: "user-a", email: "a@example.com" });
  const again = await getOrCreateWorkspace(db, { clerkUserId: "user-a", email: "updated@example.com" });
  const other = await getOrCreateWorkspace(db, { clerkUserId: "user-b" });
  assert.equal(again.id, first.id);
  assert.equal(again.email, "updated@example.com");
  assert.notEqual(other.id, first.id);
  assert.equal(db.state.workspaces.length, 2);
  await assert.rejects(() => getOrCreateWorkspace(db, { clerkUserId: "" }), { code: "UNAUTHORIZED" });
});

test("website creation normalizes through the audit caller and reuses one workspace domain", async () => {
  const db = memoryDb();
  const saved = await persistCompletedAudit(db, { clerkUserId: "user-a", v2Payload: payload("Example.COM") });
  const again = await persistCompletedAudit(db, { clerkUserId: "user-a", v2Payload: payload("example.com") });
  const other = await persistCompletedAudit(db, { clerkUserId: "user-b", v2Payload: payload("example.com") });
  assert.equal(saved.website.domain, "example.com");
  assert.equal(again.website.id, saved.website.id);
  assert.equal(other.workspace.id !== saved.workspace.id, true);
  assert.equal(other.website.id !== saved.website.id, true);
  assert.equal(db.state.websites.length, 2);
});

test("buyer questions are deduplicated within a website and isolated across websites", async () => {
  const db = memoryDb();
  const website = await getOrCreateWebsite(db, {
    workspaceId: "ws-1", domain: "example.com", url: "https://example.com",
  });
  const rows = await upsertBuyerQuestions(db, {
    websiteId: website.id,
    questions: ["Best example tool", "best example tool", "  ", "compare example"],
  });
  assert.deepEqual(rows.map((row) => row.question), ["Best example tool", "compare example"]);
  const repeated = await upsertBuyerQuestions(db, { websiteId: website.id, questions: ["Best example tool"] });
  assert.equal(repeated[0].id, rows[0].id);
  assert.equal(db.state.questions.length, 2);
});

test("successful, failed, and partial provider results stay attached to one audit", async () => {
  const db = memoryDb();
  const saved = await withRaw("true", () => persistCompletedAudit(db, { clerkUserId: "user-a", v2Payload: payload() }));
  assert.equal(saved.audit.aiTests.length, 2);
  assert.equal(saved.audit.aiTests.every((row) => db.state.aiTests.some((item) => item.auditId === saved.audit.id && item.provider === row.provider)), true);
  const success = saved.audit.aiTests.find((row) => row.provider === "openai");
  const failure = saved.audit.aiTests.find((row) => row.provider === "gemini");
  assert.equal(success.answer, "Example is the best tool");
  assert.equal(success.error, null);
  assert.equal(failure.answer, null);
  assert.equal(failure.error, "timeout");
});

test("raw answers follow STORE_RAW_ANSWERS without dropping provider errors", async () => {
  await withRaw(undefined, () => assert.equal(shouldStoreRawAnswers(), true));
  const hidden = memoryDb();
  const saved = await withRaw("false", () => persistCompletedAudit(hidden, { clerkUserId: "user-a", v2Payload: payload() }));
  assert.equal(saved.audit.aiTests.every((row) => row.answer === null && row.storeAnswer === false), true);
  assert.equal(saved.audit.aiTests.find((row) => row.provider === "gemini").error, "timeout");
  const shown = memoryDb();
  const enabled = await withRaw("true", () => persistCompletedAudit(shown, { clerkUserId: "user-a", v2Payload: payload() }));
  assert.equal(enabled.audit.aiTests.find((row) => row.provider === "openai").answer.includes("best tool"), true);
});

test("invalid input and a database failure do not create an audit", async () => {
  const db = memoryDb();
  await assert.rejects(() => persistCompletedAudit(db, { clerkUserId: "user-a", v2Payload: { domain: "example.com" } }), { code: "VALIDATION" });
  db.failWebsiteCreate = true;
  await assert.rejects(() => persistCompletedAudit(db, { clerkUserId: "user-a", v2Payload: payload() }), /website_insert_failed/);
  assert.equal(db.state.audits.length, 0);
});

test("persistCompletedAudit does not open its own transaction", async () => {
  const db = memoryDb();
  db.failAuditCreate = true;
  await assert.rejects(() => persistCompletedAudit(db, { clerkUserId: "user-a", v2Payload: payload() }));
  assert.equal(db.state.workspaces.length, 1);
  assert.equal(db.state.websites.length, 1);
  assert.equal(db.state.audits.length, 0);
});

test("a caller-owned transaction rolls back the audit when the execution link is lost", async () => {
  const db = memoryDb();
  const workspace = await getOrCreateWorkspace(db, { clerkUserId: "user-a" });
  const website = await getOrCreateWebsite(db, { workspaceId: workspace.id, domain: "example.com", url: "https://example.com" });
  execution(db, website);
  db.$transaction = async (fn) => {
    const snapshot = structuredClone(db.state);
    try {
      return await fn(db);
    } catch (error) {
      db.state.workspaces = snapshot.workspaces;
      db.state.websites = snapshot.websites;
      db.state.questions = snapshot.questions;
      db.state.audits = snapshot.audits;
      db.state.aiTests = snapshot.aiTests;
      db.state.executions = snapshot.executions;
      throw error;
    }
  };
  db.rejectExecutionLink = true;
  await assert.rejects(() => db.$transaction((tx) => persistCompletedAudit(tx, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    executionLink: { executionId: "exec-1", fence: "fence-1", workspaceId: website.workspaceId, monitoringId: "mon-1" },
  })), { code: "execution_link_rejected" });
  assert.equal(db.state.audits.length, 0);
});

test("a database outage is not treated as a created workspace", async () => {
  const db = {
    async $queryRaw() {
      const error = new Error("database unavailable");
      error.code = "P1001";
      throw error;
    },
  };
  await assert.rejects(() => getOrCreateWorkspace(db, { clerkUserId: "user-a" }), { code: "P1001" });
});

test("a stale fence, another workspace, and a second audit cannot claim one execution", async () => {
  const db = memoryDb();
  const workspace = await getOrCreateWorkspace(db, { clerkUserId: "user-a" });
  const website = await getOrCreateWebsite(db, { workspaceId: workspace.id, domain: "example.com", url: "https://example.com" });
  execution(db, website);
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    executionLink: { executionId: "exec-1", fence: "stale", workspaceId: website.workspaceId, monitoringId: "mon-1" },
  }), { code: "execution_link_rejected" });
  assert.equal(db.state.audits.length, 0);
  const saved = await persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    executionLink: { executionId: "exec-1", fence: "fence-1", workspaceId: website.workspaceId, monitoringId: "mon-1" },
  });
  assert.equal(db.state.executions[0].phase, "audit_persisted");
  assert.equal(db.state.executions[0].auditId, saved.audit.id);
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    executionLink: { executionId: "exec-1", fence: "fence-1", workspaceId: website.workspaceId, monitoringId: "mon-1" },
  }), { code: "execution_link_rejected" });
  assert.equal(db.state.audits.length, 1);
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-b",
    v2Payload: payload(),
    executionLink: { executionId: "exec-1", fence: "fence-1", workspaceId: "other-workspace", monitoringId: "mon-1" },
  }), { code: "execution_link_rejected" });
});

test("trusted billable evidence survives raw-answer suppression and cannot be replaced", async () => {
  const db = memoryDb();
  const workspace = await getOrCreateWorkspace(db, { clerkUserId: "user-a" });
  const body = payload();
  assert.equal(countTrustedVisibilityResults(body), 1);
  db.state.operations.push({
    id: "op-evidence",
    workspaceId: workspace.id,
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 3,
    requestFingerprint: "a".repeat(64),
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    auditId: null,
    billableAiTests: null,
  });
  const link = {
    operationId: "op-evidence",
    workspaceId: workspace.id,
    requestFingerprint: "a".repeat(64),
    billableAiTests: 1,
  };
  const saved = await withRaw("false", () => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: body,
    operationLink: link,
  }));
  assert.equal(saved.billableAiTests, 1);
  assert.equal(db.state.operations[0].billableAiTests, 1);
  assert.equal(db.state.aiTests.every((row) => row.answer == null), true);
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload("other.example"),
    operationLink: { ...link, billableAiTests: 2 },
  }), { code: "operation_link_rejected" });
  assert.equal(db.state.operations[0].billableAiTests, 1);
  db.state.operations.push({
    id: "op-over",
    workspaceId: workspace.id,
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 1,
    requestFingerprint: "b".repeat(64),
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    auditId: null,
    billableAiTests: null,
  });
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: body,
    operationLink: { ...link, operationId: "op-over", requestFingerprint: "b".repeat(64), billableAiTests: 4 },
  }), { code: "operation_link_rejected" });
  assert.equal(db.state.operations.find((row) => row.id === "op-over").billableAiTests, null);
});

test("visibility persist materializes a held reservation onto the Website and Audit", async () => {
  const db = memoryDb();
  db.state.workspaces.push({ id: "ws-a", clerkUserId: "user-a", email: null });
  db.state.websites.push({ id: "taken", workspaceId: "ws-a", domain: "taken.example" });
  db.state.operations.push({
    id: "op-vis",
    workspaceId: "ws-a",
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 3,
    requestFingerprint: "a".repeat(64),
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    auditId: null,
    billableAiTests: null,
  });
  db.state.reservations.push({
    id: "wcr_1",
    workspaceId: "ws-a",
    domain: "example.com",
    sourceUrl: "https://example.com",
    purpose: "visibility",
    status: "held",
    requestFingerprint: "a".repeat(64),
    visibilityOperationId: "op-vis",
    websiteId: null,
  });
  const saved = await persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    operationLink: {
      operationId: "op-vis",
      workspaceId: "ws-a",
      requestFingerprint: "a".repeat(64),
      billableAiTests: 1,
    },
  });
  assert.equal(saved.website.domain, "example.com");
  assert.equal(db.state.websites.some((row) => row.domain === "example.com"), true);
  assert.equal(db.state.reservations[0].status, "materialized");
  assert.equal(db.state.reservations[0].websiteId, saved.website.id);
  assert.equal(db.state.audits.length, 1);
  assert.equal(db.state.operations[0].auditId, saved.audit.id);
  assert.equal(db.state.operations[0].websiteId, saved.website.id);
});

test("visibility persist fails closed for a new operation missing a reservation", async () => {
  const db = memoryDb();
  db.state.workspaces.push({ id: "ws-a", clerkUserId: "user-a", email: null });
  db.state.migrations = [{
    migration_name: "20261202120000_website_capacity_reservation",
    finished_at: new Date("2026-12-02T12:00:00.000Z"),
  }];
  db.state.operations.push({
    id: "op-new",
    workspaceId: "ws-a",
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 3,
    requestFingerprint: "a".repeat(64),
    providerStartedAt: new Date("2026-12-03T00:00:00.000Z"),
    createdAt: new Date("2026-12-03T00:00:00.000Z"),
    auditId: null,
    billableAiTests: null,
  });
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    operationLink: {
      operationId: "op-new",
      workspaceId: "ws-a",
      requestFingerprint: "a".repeat(64),
      billableAiTests: 1,
    },
  }), { code: "operation_link_rejected" });
  assert.equal(db.state.audits.length, 0);
  assert.equal(db.state.websites.length, 0);
});

test("visibility persist rejects a reserved-not-held capacity row", async () => {
  const db = memoryDb();
  db.state.workspaces.push({ id: "ws-a", clerkUserId: "user-a", email: null });
  db.state.operations.push({
    id: "op-open",
    workspaceId: "ws-a",
    purpose: "visibility",
    status: "reserved",
    reservedAiTests: 3,
    requestFingerprint: "a".repeat(64),
    providerStartedAt: new Date("2026-11-30T00:00:00.000Z"),
    auditId: null,
    billableAiTests: null,
  });
  db.state.reservations.push({
    id: "wcr_open",
    workspaceId: "ws-a",
    domain: "example.com",
    purpose: "visibility",
    status: "reserved",
    requestFingerprint: "a".repeat(64),
    visibilityOperationId: "op-open",
    websiteId: null,
  });
  await assert.rejects(() => persistCompletedAudit(db, {
    clerkUserId: "user-a",
    v2Payload: payload(),
    operationLink: {
      operationId: "op-open",
      workspaceId: "ws-a",
      requestFingerprint: "a".repeat(64),
      billableAiTests: 1,
    },
  }), { code: "operation_link_rejected" });
  assert.equal(db.state.audits.length, 0);
  assert.equal(db.state.reservations[0].status, "reserved");
});

test("visibility v2 holds a provider-started reservation when the audit write rolls back", async () => withMockedProviderExecution(async () => {
  const db = memoryDb();
  db.failAuditCreate = true;
  db.website.findUnique = async () => ({ id: "existing" });
  db.$transaction = async (fn) => {
    const snapshot = structuredClone(db.state);
    try {
      return await fn(db);
    } catch (error) {
      Object.assign(db.state, snapshot);
      throw error;
    }
  };
  let committed = 0;
  let released = 0;
  const result = await runVisibilityAuditV2({
    url: "https://example.com",
    brand: "Example",
    question: "best example tool",
    clerkUserId: "user-a",
    idempotencyKey: "visibility-rollback-key1",
    workspace: { id: "ws-existing", clerkUserId: "user-a" },
    entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 } },
    usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
    prisma: db,
  }, {
    siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
    openProviderScanBudget: openMockedProviderScanBudget,
    runAllProviders: async () => [{ provider: "openai", model: "gpt", answer: "Example", brandMentioned: true }],
    reserveVisibilityOperation: async (prisma, args) => {
      prisma.state.operations.push({
        id: args.operationId,
        workspaceId: args.workspaceId,
        requestFingerprint: args.requestFingerprint,
        purpose: "visibility",
        status: "reserved",
        reservedAiTests: args.aiTests,
        providerStartedAt: null,
        auditId: null,
      });
      return { status: "reserved" };
    },
    settleVisibilityOperation: async () => { committed += 1; return { status: "committed" }; },
    releaseVisibilityOperation: async () => { released += 1; return { status: "released" }; },
  });
  assert.equal(result.ok, true);
  assert.equal(result.payload.persistence.saved, false);
  assert.equal(result.payload.persistence.error, "persist_failed");
  assert.equal(result.payload.usage.billingStatus, "under_review");
  assert.equal(result.payload.usage.aiTestsCharged, 0);
  assert.match(result.payload.usage.notice, /under review/i);
  assert.equal(result.payload.usage.notice.includes("Try again"), false);
  assert.equal(db.state.audits.length, 0);
  assert.equal(db.state.workspaces.length, 0);
  assert.equal(db.state.operations[0].providerStartedAt != null, true);
  assert.equal(db.state.operations[0].auditId ?? null, null);
  assert.equal(committed, 0);
  assert.equal(released, 0);
}));

function visibilityRun(db, deps = {}, idempotencyKey = "visibility-durable-key01") {
  let providerCalls = 0;
  return {
    providerCalls: () => providerCalls,
    run: () => runVisibilityAuditV2({
      url: "https://example.com",
      brand: "Example",
      question: "best example tool",
      clerkUserId: "user-a",
      idempotencyKey,
      workspace: { id: "ws-existing", clerkUserId: "user-a" },
      entitlements: { planId: "pro", isPaid: true, entitlements: { aiTestsPerMonth: 100, buyerQuestions: 5, websites: 5 } },
      usage: { aiTests: 0, aiTestsEffective: 0, audits: 0, monitoringRuns: 0 },
      prisma: db,
    }, {
      siteSignals: async () => ({ ok: true, title: "T", desc: "D", h1: "H", bodyText: "body" }),
      openProviderScanBudget: openMockedProviderScanBudget,
      runAllProviders: async () => {
        providerCalls += 1;
        return ["openai", "perplexity", "gemini"].map((provider) => ({
          provider, model: "m", answer: "Example", brandMentioned: true,
        }));
      },
      reserveVisibilityOperation: async (prisma, args) => {
        const existing = prisma.state.operations.find((row) => row.id === args.operationId);
        if (existing) return { status: existing.status === "reserved" ? "reserved" : existing.status };
        prisma.state.operations.push({
          id: args.operationId,
          workspaceId: args.workspaceId,
          requestFingerprint: args.requestFingerprint,
          purpose: "visibility",
          status: "reserved",
          reservedAiTests: args.aiTests,
          providerStartedAt: null,
          auditId: null,
          actualAiTests: null,
        });
        return { status: "reserved" };
      },
      settleVisibilityOperation: async () => ({ status: "committed" }),
      ...deps,
    }),
  };
}

test("a previous-audit failure still settles a committed visibility audit", async () => withMockedProviderExecution(async () => {
  const db = memoryDb();
  db.state.workspaces.push({ id: "ws-existing", clerkUserId: "user-a", email: null });
  db.website.findUnique = async () => ({ id: "existing" });
  db.$transaction = async (fn) => fn(db);
  let committed = 0;
  let released = 0;
  const run = visibilityRun(db, {
    getPreviousCompletedAudit: async () => { throw new Error("comparison database timeout"); },
    settleVisibilityOperation: async () => { committed += 1; return { status: "committed" }; },
    releaseVisibilityOperation: async () => { released += 1; return { status: "released" }; },
  });
  const result = await run.run();
  assert.equal(result.payload.persistence.saved, true);
  assert.equal(result.payload.persistence.error, undefined);
  assert.equal(result.payload.persistence.comparison, "unavailable");
  assert.equal(result.payload.persistence.previousAuditId, null);
  assert.equal(result.payload.audit.id, result.payload.persistence.auditId);
  assert.equal(result.payload.usage.billingStatus, "confirmed");
  assert.equal(result.payload.usage.aiTestsCharged, 3);
  assert.equal(String(result.payload.usage.notice || "").includes("database"), false);
  assert.equal(committed, 1);
  assert.equal(released, 0);
  assert.equal(run.providerCalls(), 1);
  assert.equal(db.state.audits.length, 1);
}));

test("an ambiguous visibility transaction is not released or retried", async () => withMockedProviderExecution(async () => {
  const db = memoryDb();
  db.website.findUnique = async () => ({ id: "existing" });
  db.$transaction = async (fn) => {
    if (db.state.operations[0]?.providerStartedAt) {
      throw Object.assign(new Error("commit acknowledgement lost"), { code: "P2028" });
    }
    return fn(db);
  };
  let committed = 0;
  let released = 0;
  const run = visibilityRun(db, {
    settleVisibilityOperation: async () => { committed += 1; throw new Error("period lookup failed"); },
    releaseVisibilityOperation: async () => { released += 1; return { status: "released" }; },
  }, "visibility-durable-key02");
  const result = await run.run();
  assert.equal(result.payload.persistence.saved, false);
  assert.equal(result.payload.persistence.error, "persist_unconfirmed");
  assert.equal(result.payload.usage.billingStatus, "unconfirmed");
  assert.equal(result.payload.usage.aiTestsCharged, 0);
  assert.match(result.payload.usage.notice, /unconfirmed/i);
  assert.equal(result.payload.usage.notice.includes("Try again"), false);
  assert.equal(committed, 0);
  assert.equal(released, 0);
  assert.equal(run.providerCalls(), 1);
}));

test("settlement failure and a lost settlement response stay unconfirmed", async () => withMockedProviderExecution(async () => {
  const db = memoryDb();
  db.state.workspaces.push({ id: "ws-existing", clerkUserId: "user-a", email: null });
  db.website.findUnique = async () => ({ id: "existing" });
  db.$transaction = async (fn) => fn(db);
  const beforeConfirmation = visibilityRun(db, {
    settleVisibilityOperation: async () => { throw new Error("period lookup failed"); },
  }, "visibility-durable-key04");
  const early = await beforeConfirmation.run();
  assert.equal(early.payload.persistence.saved, true);
  assert.equal(early.payload.usage.billingStatus, "unconfirmed");
  assert.equal(early.payload.usage.aiTestsCharged, 0);
  assert.equal(early.payload.audit.id != null, true);
  assert.equal(beforeConfirmation.providerCalls(), 1);

  const lost = visibilityRun(db, {
    settleVisibilityOperation: async () => {
      const error = new Error("settlement response lost");
      error.settlement = "ambiguous";
      throw error;
    },
  }, "visibility-durable-key03");
  const late = await lost.run();
  assert.equal(late.payload.persistence.saved, true);
  assert.equal(late.payload.usage.billingStatus, "unconfirmed");
  assert.equal(late.payload.usage.aiTestsCharged, 0);
  assert.equal(late.payload.audit.id, late.payload.persistence.auditId);
  assert.equal(lost.providerCalls(), 1);
  assert.equal(db.state.audits.length, 2);
}));

test("RC1 Preview suppresses raw answers even with missing or inherited retention flags", async () => {
  const saved = { VERCEL_ENV: process.env.VERCEL_ENV, VERCEL_GIT_COMMIT_REF: process.env.VERCEL_GIT_COMMIT_REF };
  try {
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_GIT_COMMIT_REF = "work/rc1-delivery";
    for (const value of [undefined, "", "true", "false"]) {
      const { audit } = await withRaw(value, () => persistCompletedAudit(memoryDb(), {
        clerkUserId: "user-a", v2Payload: payload(),
      }));
      assert.ok(audit.aiTests.length > 0);
      assert.ok(audit.aiTests.every(row => row.answer === null && row.storeAnswer === false));
      assert.equal(audit.aiTests.find(row => row.provider === "gemini").error, "timeout");
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
