import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  approvedDatabaseName,
  approvedPort,
  approvedMigrationCount, assertApprovedDatabase,
  backendPid,
  disconnectAll,
  installApprovedPostgresEnv,
  openApprovedPostgresClient,
  serial,
  waitForBlocked,
} from "../../testing/rc1-postgres-entry.mjs";
import { consumeHashedRateLimit, consumeRequestRateLimit, utcHour } from "../request-rate-limit.js";
import { utcTimestamp } from "../../db/utc-timestamp.js";

installApprovedPostgresEnv();
const clients = [];
const prefix = `rc1c_rate_${Date.now().toString(36)}`;
const client = () => {
  const db = openApprovedPostgresClient();
  clients.push(db);
  return db;
};
const hashOf = (value) => createHash("sha256").update(value).digest("hex");

async function bucket(db, action) {
  return db.requestRateBucket.findMany({ where: { action } });
}

serial("database identity is the isolated verification target", async () => {
  const identity = await assertApprovedDatabase(client(), { expectedMigrations: approvedMigrationCount() });
  assert.equal(identity.database, approvedDatabaseName());
  assert.equal(identity.port, approvedPort());
  assert.equal(identity.migrations, approvedMigrationCount());
});

async function ownsRequestRateBucket(db) {
  const [row] = await db.$queryRaw`
    SELECT pg_catalog.pg_get_userbyid(c.relowner) = current_user AS owns
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'RequestRateBucket'
  `;
  return row?.owns === true;
}

serial("concurrent first inserts of one bucket overlap and leave one row", async () => {
  const action = `${prefix}_first`;
  const setup = client();
  if (await ownsRequestRateBucket(setup)) {
    await setup.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION rc1c_pause_insert() RETURNS trigger
      LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.action LIKE 'rc1c_pause_%' THEN
          PERFORM pg_sleep(0.4);
        END IF;
        RETURN NEW;
      END
      $fn$
    `);
    await setup.$executeRawUnsafe(`
      DROP TRIGGER IF EXISTS rc1c_pause_insert ON "RequestRateBucket"
    `);
    await setup.$executeRawUnsafe(`
      CREATE TRIGGER rc1c_pause_insert
      BEFORE INSERT ON "RequestRateBucket"
      FOR EACH ROW EXECUTE FUNCTION rc1c_pause_insert()
    `);
  } else {
    const [trigger] = await setup.$queryRaw`
      SELECT t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'RequestRateBucket' AND t.tgname = 'rc1c_pause_insert'
    `;
    assert.equal(trigger?.tgname, "rc1c_pause_insert");
  }
  const pauseAction = `rc1c_pause_${action}`;
  const left = client();
  const right = client();
  const watch = client();
  try {
    const writes = Promise.all([
      consumeHashedRateLimit(left, { identity: "first-user", action: pauseAction, limit: 5 }),
      consumeHashedRateLimit(right, { identity: "first-user", action: pauseAction, limit: 5 }),
    ]);
    const deadline = Date.now() + 8000;
    let overlapped = [];
    while (Date.now() < deadline) {
      overlapped = await watch.$queryRaw`
        SELECT pid::int AS pid
        FROM pg_stat_activity
        WHERE state = 'active'
          AND pid <> pg_backend_pid()
          AND (query ILIKE '%RequestRateBucket%' OR wait_event = 'Timeout')
      `;
      if (overlapped.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const results = await writes;
    assert.ok(overlapped.length >= 2, "both first inserts were active in PostgreSQL together");
    assert.deepEqual(results.map((result) => result.ok), [true, true]);
    const rows = await bucket(watch, pauseAction);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 2);
  } finally {
    if (await ownsRequestRateBucket(setup)) {
      await setup.$executeRawUnsafe(`DROP TRIGGER IF EXISTS rc1c_pause_insert ON "RequestRateBucket"`);
      await setup.$executeRawUnsafe(`DROP FUNCTION IF EXISTS rc1c_pause_insert()`);
    }
  }
});

serial("two connections compete for the last quota slot", async () => {
  const action = `${prefix}_last`;
  const identity = "last-slot-user";
  const now = new Date("2098-04-01T04:10:00.000Z");
  const holder = client();
  const left = client();
  const right = client();
  const watch = client();
  await consumeHashedRateLimit(holder, { identity, action, limit: 2, now });
  const windowStart = utcHour(now);
  const keyHash = hashOf(identity);
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  let locked;
  const lockedPromise = new Promise((resolve) => {
    locked = resolve;
  });
  const hold = holder.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "count" FROM "RequestRateBucket"
      WHERE "keyHash" = ${keyHash} AND "action" = ${action}
        AND "windowStart" = ${utcTimestamp(windowStart)}::timestamp(3)
      FOR UPDATE
    `;
    locked();
    await released;
  }, { timeout: 20000, maxWait: 5000 });
  await lockedPromise;
  const leftPid = await backendPid(left);
  const rightPid = await backendPid(right);
  const race = Promise.all([
    consumeHashedRateLimit(left, { identity, action, limit: 2, now }),
    consumeHashedRateLimit(right, { identity, action, limit: 2, now }),
  ]);
  const blocked = await waitForBlocked(watch, [leftPid, rightPid]);
  release();
  const results = await race;
  await hold;
  assert.equal(blocked.length >= 2, true);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => result.limited).length, 1);
  const [row] = await bucket(watch, action);
  assert.equal(row.count, 2);
});

serial("denied requests and independent counters stay within their limits", async () => {
  const db = client();
  const now = new Date("2098-04-01T05:10:00.000Z");
  const first = await consumeHashedRateLimit(db, { identity: "user-a", action: `${prefix}_a`, limit: 1, now });
  const denied = await consumeHashedRateLimit(db, { identity: "user-a", action: `${prefix}_a`, limit: 1, now });
  const otherAction = await consumeHashedRateLimit(db, { identity: "user-a", action: `${prefix}_b`, limit: 1, now });
  const otherIdentity = await consumeHashedRateLimit(db, { identity: "user-b", action: `${prefix}_a`, limit: 1, now });
  assert.equal(first.ok, true);
  assert.equal(denied.limited, true);
  assert.equal(otherAction.ok, true);
  assert.equal(otherIdentity.ok, true);
  const rows = await db.requestRateBucket.findMany({ where: { action: { in: [`${prefix}_a`, `${prefix}_b`] } } });
  assert.equal(rows.length, 3);
  assert.ok(rows.every((row) => row.count === 1));
});

serial("a UTC hour rollover creates a separate bucket", async () => {
  const db = client();
  const action = `${prefix}_hour`;
  await consumeHashedRateLimit(db, { identity: "hour-user", action, limit: 1, now: new Date("2098-04-01T06:59:00.000Z") });
  const next = await consumeHashedRateLimit(db, { identity: "hour-user", action, limit: 1, now: new Date("2098-04-01T07:00:00.000Z") });
  assert.equal(next.ok, true);
  const rows = await bucket(db, action);
  assert.equal(rows.length, 2);
});

serial("missing, invalid, and spoofed addresses fail closed before a bucket write", async () => {
  const db = client();
  const action = `${prefix}_ip`;
  const missing = await consumeRequestRateLimit(db, {
    request: new Request("https://agenticaso.test/api/scan"),
    action,
    limit: 5,
  });
  const spoofed = await consumeRequestRateLimit(db, {
    request: new Request("https://agenticaso.test/api/scan", {
      headers: { "x-forwarded-for": "203.0.113.8", "x-real-ip": "203.0.113.9" },
    }),
    action,
    limit: 5,
  });
  const invalid = await consumeRequestRateLimit(db, {
    request: new Request("https://agenticaso.test/api/scan", {
      headers: { "x-vercel-forwarded-for": "not-an-ip" },
    }),
    action,
    limit: 5,
  });
  const trusted = await consumeRequestRateLimit(db, {
    request: new Request("https://agenticaso.test/api/scan", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.10",
        "x-forwarded-for": "198.51.100.20",
      },
    }),
    action,
    limit: 5,
  });
  assert.equal(missing.unavailable, true);
  assert.equal(spoofed.unavailable, true);
  assert.equal(invalid.unavailable, true);
  assert.equal(trusted.ok, true);
  const rows = await bucket(db, action);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].keyHash, hashOf("203.0.113.10"));
  assert.equal(rows[0].keyHash.includes("203.0.113.10"), false);
});

serial("a database error fails closed and the next real call uses the database count", async () => {
  const db = client();
  const action = `${prefix}_error`;
  const original = db.$queryRaw.bind(db);
  db.$queryRaw = async () => {
    throw new Error("database unavailable");
  };
  const failed = await consumeHashedRateLimit(db, { identity: "error-user", action, limit: 2 });
  db.$queryRaw = original;
  const recovered = await consumeHashedRateLimit(db, { identity: "error-user", action, limit: 2 });
  assert.equal(failed.unavailable, true);
  assert.equal(failed.ok, false);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.count, 1);
  const rows = await bucket(db, action);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
});

serial("a rate-limit hour stays on the UTC clock under Asia/Kolkata", async () => {
  const db = client();
  const action = `${prefix}_tz`;
  const [session] = await db.$queryRaw`SELECT current_setting('TimeZone') AS "TimeZone"`;
  const originalZone = session.TimeZone;
  await db.$executeRaw`SELECT set_config('TimeZone', 'Asia/Kolkata', false)`;
  try {
    const consumed = await consumeHashedRateLimit(db, {
      identity: "tz-user",
      action,
      limit: 2,
      now: new Date("2097-09-02T01:15:00.000Z"),
    });
    assert.equal(consumed.ok, true);
    const [row] = await db.$queryRaw`
      SELECT to_char("windowStart", 'YYYY-MM-DD HH24:MI:SS.MS') AS window_clock
      FROM "RequestRateBucket"
      WHERE "action" = ${action}
    `;
    assert.equal(row.window_clock, "2097-09-02 01:00:00.000");
  } finally {
    await db.$executeRaw`SELECT set_config('TimeZone', ${originalZone}, false)`;
  }
});

serial("stored identities are SHA-256 hashes", async () => {
  const db = client();
  const action = `${prefix}_hash`;
  const identity = "user_123:owner@example.com";
  await consumeHashedRateLimit(db, { identity, action, limit: 1 });
  const [row] = await bucket(db, action);
  assert.equal(row.keyHash, hashOf(identity));
  assert.equal(row.keyHash.includes("owner@example.com"), false);
  assert.equal(row.keyHash.includes("user_123"), false);
  assert.equal(JSON.stringify(row).includes("owner@example.com"), false);
});

test.after(async () => {
  const db = clients[0] || client();
  await db.requestRateBucket.deleteMany({ where: { action: { startsWith: prefix } } });
  await db.requestRateBucket.deleteMany({ where: { action: { startsWith: `rc1c_pause_${prefix}` } } });
  if (await ownsRequestRateBucket(db)) {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS rc1c_pause_insert ON "RequestRateBucket"`).catch(() => {});
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS rc1c_pause_insert()`).catch(() => {});
  }
  await disconnectAll(clients);
});
