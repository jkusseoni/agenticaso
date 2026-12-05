import assert from "node:assert/strict";
import test from "node:test";
import { assertRc1Url, rc1DatabaseUrl } from "../rc1-postgres-target.mjs";
import { postgresTargetMode, approvedPort, assertApprovedTargetUrl } from "../rc1-postgres-entry.mjs";
import {
  assertAuthRehearsalUrl,
  authRehearsalDatabase,
  authRehearsalDatabaseUrl,
  authRehearsalOwner,
  authRehearsalPort,
  authRehearsalRuntime,
} from "../rc1-auth-rehearsal-target.mjs";

const localEnv = { CI: undefined, GITHUB_ACTIONS: undefined, RC1_CI_DATABASE_URL: undefined };

test("the 55432 verification guard rejects the 55434 auth-rehearsal identity", () => {
  const rehearsal = authRehearsalDatabaseUrl().toString();
  assert.throws(() => assertRc1Url(rehearsal), /Rejected database/);
  assert.throws(() => assertApprovedTargetUrl(rehearsal, localEnv), /Rejected database/);
  assert.equal(postgresTargetMode(localEnv), "local");
  assert.equal(approvedPort(localEnv), 55432);
  assert.notEqual(approvedPort(localEnv), authRehearsalPort());
});

test("the auth-rehearsal target accepts only 127.0.0.1:55434 / rc1_d32_auth", () => {
  assert.equal(authRehearsalPort(), 55434);
  assert.equal(authRehearsalDatabase(), "rc1_d32_auth");
  assert.equal(authRehearsalOwner(), "rc1_d32_owner");
  assert.equal(authRehearsalRuntime(), "rc1_d32_app");
  assert.doesNotThrow(() => assertAuthRehearsalUrl(authRehearsalDatabaseUrl().toString()));
  assert.doesNotThrow(() => assertAuthRehearsalUrl(authRehearsalDatabaseUrl({ user: "rc1_d32_app" }).toString(), { user: "rc1_d32_app" }));
  assert.throws(() => assertAuthRehearsalUrl(rc1DatabaseUrl().toString()), /Rejected database/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner@127.0.0.1:5432/rc1_d32_auth"), /Rejected database/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner@127.0.0.1:5433/rc1_d32_auth"), /Rejected database/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner@127.0.0.1:55432/rc1_d32_auth"), /Rejected database/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner@127.0.0.1:55433/rc1_d32_auth"), /Rejected database/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner@ep-example.neon.tech:55434/rc1_d32_auth"), /Rejected database/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner:secret@127.0.0.1:55434/rc1_d32_auth"), /Rejected database credential/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_bootstrap@127.0.0.1:55434/rc1_d32_auth"), /Rejected database user/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://agenticaso_test_admin@127.0.0.1:55434/rc1_d32_auth"), /Rejected database user/);
  assert.throws(() => assertAuthRehearsalUrl("postgresql://rc1_d32_owner@127.0.0.1:55434/agenticaso_rc1_verification"), /Rejected database name/);
});
