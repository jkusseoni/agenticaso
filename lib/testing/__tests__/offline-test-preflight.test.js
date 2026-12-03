import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { assertOfflineTestFiles, missingTestFiles, referencedTestFiles } from "../offline-test-preflight.js";

const command = JSON.parse(readFileSync("package.json", "utf8")).scripts.test;

test("a referenced missing test file fails the offline preflight", () => {
  const missing = missingTestFiles([
    "lib/db/__tests__/persistence.test.js",
    "lib/db/__tests__/does-not-exist.test.js",
  ], (file) => file.endsWith("persistence.test.js"));
  assert.deepEqual(missing, ["lib/db/__tests__/does-not-exist.test.js"]);
  assert.throws(
    () => assertOfflineTestFiles("node --test lib/db/__tests__/does-not-exist.test.js", () => false),
    /Missing test file: lib\/db\/__tests__\/does-not-exist\.test\.js/,
  );
});

test("a missing file mixed with an existing file fails before the suite", () => {
  const mixed = "node --test lib/db/__tests__/does-not-exist.test.js lib/db/__tests__/migration-safety-gate.test.js";
  const node = spawnSync(process.execPath, [
    "--test",
    "lib/db/__tests__/does-not-exist.test.js",
    "lib/db/__tests__/migration-safety-gate.test.js",
  ], { encoding: "utf8" });
  assert.equal(node.status, 0);
  assert.equal(node.stderr.includes("Could not find"), false);
  assert.throws(() => assertOfflineTestFiles(mixed), /Missing test file: lib\/db\/__tests__\/does-not-exist\.test\.js/);
});

test("the npm test command names an existing file for every offline test", () => {
  const files = assertOfflineTestFiles(command);
  assert.equal(files.includes("lib/db/__tests__/persistence.test.js"), true);
  assert.equal(files.some((file) => file.includes("postgres.integration")), false);
  assert.equal(new Set(files).size, files.length);
});

test("the preflight reads the node --test file list", () => {
  assert.deepEqual(
    referencedTestFiles("node lib/testing/offline-test-preflight.js && node --test one.test.js two.test.js"),
    ["one.test.js", "two.test.js"],
  );
});
