/**
 * One-shot P0 fixture cleanup. Not used by production request paths.
 * Call run() from node:test after(). Never register an async beforeExit listener.
 */

function wrapErrors(name, cleanupErrors, disconnectErrors) {
  const error = new Error(name);
  error.cleanupErrors = cleanupErrors;
  error.disconnectErrors = disconnectErrors;
  error.cause = cleanupErrors[0] || disconnectErrors[0];
  return error;
}

export function createP0FixtureCleanup({
  deleteOwned,
  disconnectClient,
} = {}) {
  const owned = [];
  const clients = [];
  let cleaned = false;
  let disconnected = false;
  let queriesAfterDisconnect = 0;
  let runCount = 0;

  function assertConnected(action) {
    if (!disconnected) return;
    queriesAfterDisconnect += 1;
    throw new Error(`p0_cleanup_query_after_disconnect:${action}`);
  }

  return {
    trackClient(client) {
      if (!client) throw new Error("p0_cleanup_missing_client");
      clients.push(client);
      return client;
    },
    trackOwned(id) {
      if (id == null || id === "") throw new Error("p0_cleanup_missing_owned_id");
      owned.push(id);
      return id;
    },
    get owned() {
      return owned.slice();
    },
    get clients() {
      return clients.slice();
    },
    get cleaned() {
      return cleaned;
    },
    get disconnected() {
      return disconnected;
    },
    get queriesAfterDisconnect() {
      return queriesAfterDisconnect;
    },
    get runCount() {
      return runCount;
    },
    async run() {
      runCount += 1;
      if (cleaned) return { skipped: true, runCount };
      cleaned = true;
      const cleanupErrors = [];
      const disconnectErrors = [];
      try {
        const ids = owned.slice();
        const connection = clients[0];
        for (const id of ids) {
          try {
            assertConnected(`delete:${id}`);
            if (typeof deleteOwned === "function") await deleteOwned(connection, id);
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
      } finally {
        disconnected = true;
        for (const client of clients.slice()) {
          try {
            if (typeof disconnectClient === "function") await disconnectClient(client);
          } catch (error) {
            disconnectErrors.push(error);
          }
        }
        owned.length = 0;
        clients.length = 0;
      }
      if (cleanupErrors.length > 0 || disconnectErrors.length > 0) {
        throw wrapErrors("p0_cleanup_failed", cleanupErrors, disconnectErrors);
      }
      return { skipped: false, runCount };
    },
  };
}

export function visibilityUsageOperationStateCheck(row) {
  const monitoring = row.purpose === "monitoring"
    && row.auditId == null
    && row.websiteId == null
    && row.providerStartedAt == null
    && row.requestFingerprint == null
    && row.billableAiTests == null;
  const unstarted = row.purpose === "visibility"
    && row.providerStartedAt == null
    && row.auditId == null
    && row.websiteId == null
    && row.billableAiTests == null
    && (row.status !== "committed" || row.requestFingerprint == null)
    && (row.status !== "released" || row.providerStartedAt == null);
  const providerStarted = row.purpose === "visibility"
    && row.providerStartedAt != null
    && row.requestFingerprint != null
    && row.auditId == null
    && row.websiteId == null
    && row.billableAiTests == null
    && row.status === "reserved";
  const evidence = row.purpose === "visibility"
    && row.providerStartedAt != null
    && row.requestFingerprint != null
    && row.auditId != null
    && row.websiteId != null
    && row.billableAiTests != null
    && row.billableAiTests >= 0
    && row.billableAiTests <= row.reservedAiTests
    && (row.status === "reserved" || row.status === "committed");
  return monitoring || unstarted || providerStarted || evidence;
}

export function committedReplayOperationRow({
  reservedAiTests = 3,
  actualAiTests = 3,
  billableAiTests = 3,
  requestFingerprint,
  providerStartedAt = new Date("2026-12-01T00:00:00.000Z"),
  auditId = "audit-1",
  websiteId = "web-1",
} = {}) {
  return {
    purpose: "visibility",
    status: "committed",
    reservedAiTests,
    actualAiTests,
    billableAiTests,
    requestFingerprint,
    providerStartedAt,
    auditId,
    websiteId,
  };
}
