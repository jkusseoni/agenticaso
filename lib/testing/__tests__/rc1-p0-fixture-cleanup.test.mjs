import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  committedReplayOperationRow,
  createP0FixtureCleanup,
  visibilityUsageOperationStateCheck,
} from "../rc1-p0-fixture-cleanup.mjs";

const INTEGRATION = fileURLToPath(new URL("../../ai/__tests__/visibility-execution-gate.postgres.integration.mjs", import.meta.url));
const MIGRATION = fileURLToPath(new URL("../../../prisma/migrations/20261130153000_visibility_durable_settlement/migration.sql", import.meta.url));

function fakeClient(label, disconnect = async () => {}) {
  return { label, $disconnect: disconnect };
}

test("cleanup runs exactly once", async () => {
  const deleted = [];
  const disconnected = [];
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async (_connection, id) => { deleted.push(id); },
    disconnectClient: async (client) => { disconnected.push(client.label); },
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackOwned("ws-1");
  const first = await cleanup.run();
  const second = await cleanup.run();
  assert.equal(first.skipped, false);
  assert.equal(second.skipped, true);
  assert.equal(cleanup.runCount, 2);
  assert.deepEqual(deleted, ["ws-1"]);
  assert.deepEqual(disconnected, ["a"]);
  assert.equal(cleanup.cleaned, true);
});

test("duplicate cleanup requests do not reconnect", async () => {
  let deletes = 0;
  let disconnects = 0;
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async () => { deletes += 1; },
    disconnectClient: async () => { disconnects += 1; },
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackOwned("ws-1");
  await cleanup.run();
  await cleanup.run();
  await cleanup.run();
  assert.equal(deletes, 1);
  assert.equal(disconnects, 1);
  assert.equal(cleanup.queriesAfterDisconnect, 0);
  assert.deepEqual(cleanup.owned, []);
  assert.deepEqual(cleanup.clients, []);
});

test("partial fixture setup is cleaned safely", async () => {
  const deleted = [];
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async (_connection, id) => { deleted.push(id); },
    disconnectClient: async () => {},
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackOwned("ws-created");
  await cleanup.run();
  assert.deepEqual(deleted, ["ws-created"]);
  assert.deepEqual(cleanup.owned, []);
});

test("fixture deletion failures are reported", async () => {
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async () => { throw new Error("delete_ws-a"); },
    disconnectClient: async () => {},
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackOwned("ws-a");
  await assert.rejects(() => cleanup.run(), (error) => {
    assert.equal(error.message, "p0_cleanup_failed");
    assert.equal(error.cleanupErrors.length, 1);
    assert.equal(error.cleanupErrors[0].message, "delete_ws-a");
    assert.equal(error.disconnectErrors.length, 0);
    return true;
  });
});

test("remaining owned fixtures are still attempted after a deletion failure", async () => {
  const deleted = [];
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async (_connection, id) => {
      deleted.push(id);
      if (id === "ws-a") throw new Error("delete_ws-a");
    },
    disconnectClient: async () => {},
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackOwned("ws-a");
  cleanup.trackOwned("ws-b");
  cleanup.trackOwned("ws-c");
  await assert.rejects(() => cleanup.run(), /p0_cleanup_failed/);
  assert.deepEqual(deleted, ["ws-a", "ws-b", "ws-c"]);
});

test("all clients are disconnected despite cleanup errors", async () => {
  const disconnected = [];
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async () => { throw new Error("delete_failed"); },
    disconnectClient: async (client) => { disconnected.push(client.label); },
  });
  cleanup.trackClient(fakeClient("one"));
  cleanup.trackClient(fakeClient("two"));
  cleanup.trackOwned("ws-a");
  await assert.rejects(() => cleanup.run(), /p0_cleanup_failed/);
  assert.deepEqual(disconnected, ["one", "two"]);
});

test("disconnect failures are reported", async () => {
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async () => {},
    disconnectClient: async (client) => {
      throw new Error(`disconnect_${client.label}`);
    },
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackClient(fakeClient("b"));
  await assert.rejects(() => cleanup.run(), (error) => {
    assert.equal(error.message, "p0_cleanup_failed");
    assert.equal(error.cleanupErrors.length, 0);
    assert.deepEqual(error.disconnectErrors.map((item) => item.message), [
      "disconnect_a",
      "disconnect_b",
    ]);
    return true;
  });
});

test("no database query occurs after disconnect", async () => {
  const cleanup = createP0FixtureCleanup({
    deleteOwned: async () => {},
    disconnectClient: async () => {},
  });
  cleanup.trackClient(fakeClient("a"));
  cleanup.trackOwned("ws-a");
  await cleanup.run();
  assert.equal(cleanup.disconnected, true);
  await cleanup.run();
  assert.equal(cleanup.queriesAfterDisconnect, 0);
});

test("the completed replay fixture satisfies the exact inspected lifecycle predicate", () => {
  const sql = readFileSync(MIGRATION, "utf8");
  assert.match(sql, /CONSTRAINT "VisibilityUsageOperation_state_check"/);
  assert.match(sql, /"billableAiTests" IS NOT NULL/);
  assert.match(sql, /"billableAiTests" <= "reservedAiTests"/);
  const fingerprint = "a".repeat(64);
  const invalid = committedReplayOperationRow({
    requestFingerprint: fingerprint,
    billableAiTests: null,
  });
  assert.equal(visibilityUsageOperationStateCheck(invalid), false);
  const valid = committedReplayOperationRow({ requestFingerprint: fingerprint });
  assert.equal(visibilityUsageOperationStateCheck(valid), true);
  const source = readFileSync(INTEGRATION, "utf8");
  assert.match(source, /billableAiTests:\s*3/);
  assert.match(source, /actualAiTests:\s*3/);
  assert.match(source, /status:\s*"committed"/);
});

test("the original six P0 scenarios remain registered", () => {
  const source = readFileSync(INTEGRATION, "utf8");
  const names = [...source.matchAll(/serial\("([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(names, [
    "auth-rehearsal identity is 55434 / rc1_d32_auth / rc1_d32_owner",
    "disabled execution rejects a new request with an unchanged database snapshot",
    "kill switch rejects a new request with an unchanged database snapshot",
    "completed replay remains confirmed while execution is disabled",
    "an already held operation replays under_review and is not rewritten",
    "an admitted unstarted reservation is not held or labeled not_reserved",
  ]);
  assert.doesNotMatch(source, /process\.on\(\s*["']beforeExit["']/);
  assert.match(source, /after\(async \(\) => fixtures\.run\(\)\)/);
});

test("async after cleanup exits and async beforeExit does not", () => {
  const inert = { ...process.env };
  inert.DATABASE_URL = "postgresql://inert:inert@127.0.0.1:1/inert?schema=public";
  inert.DIRECT_URL = "postgresql://inert:inert@127.0.0.1:1/inert?schema=public";
  for (const name of [
    "RC1_RUN_AUTH_REHEARSAL_POSTGRES", "RC1_RUN_LIFECYCLE_POSTGRES", "RC1_RUN_TECHNICAL_REPORT_POSTGRES",
    "OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY", "PERPLEXITY_API_KEY",
    "AICREDITS_API_KEY", "AICREDITS_BASE_URL", "RESEND_API_KEY",
  ]) delete inert[name];
  for (const name of Object.keys(inert)) {
    if (name.startsWith("NODE_TEST") || name === "TEST_WORKER_ID") delete inert[name];
  }
  const beforeExit = spawnSync(process.execPath, ["--input-type=module", "-e", `
    let n = 0;
    process.on("beforeExit", async () => {
      n += 1;
      if (n > 3) process.exit(2);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  `], { encoding: "utf8", timeout: 800, env: inert });
  assert.equal(beforeExit.status, 2);

  const dir = mkdtempSync(path.join(tmpdir(), "rc1p0-"));
  const file = path.join(dir, "after.test.mjs");
  writeFileSync(file, `import { after, test } from "node:test";
let runs = 0;
after(async () => {
  runs += 1;
  await Promise.resolve();
  if (runs !== 1) process.exit(3);
});
test("ok", () => {});
`);
  const afterHook = spawnSync(process.execPath, ["--test", "--test-timeout=1000", file], {
    encoding: "utf8",
    timeout: 800,
    env: inert,
  });
  assert.equal(afterHook.status, 0);
  const afterText = `${afterHook.stdout || ""}\n${afterHook.stderr || ""}`;
  assert.match(afterText, /(?:# )?pass 1|ℹ pass 1|tests 1/);
});
