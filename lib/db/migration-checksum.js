/**
 * Trusted checksum catalog for the approved RC1 migrations.
 *
 * Distinguishes:
 * 1. Canonical migration content integrity (approved LF SQL bytes).
 * 2. Raw file checksum (LF or CRLF checkout of the same SQL).
 * 3. Stored Prisma `_prisma_migrations.checksum` (hash of bytes Prisma read at apply).
 * 4. Prisma engine checksum compatibility (engine-side LF/CRLF comparison).
 *
 * Expected hashes are the hardcoded catalog, not a hash of the file under test.
 * Only the verified LF and CRLF representations of approved SQL are accepted.
 *
 * Schema-24 databases have the first 24 names applied. Schema-25 databases
 * have the first 25. The file inventory is 26 after the workspace-scoped
 * monitoring review key.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const SCHEMA_24_MIGRATION_COUNT = 24;
export const SCHEMA_25_MIGRATION_COUNT = 25;
export const APPROVED_MIGRATION_COUNT = 26;
export const APPROVED_SCHEMA_VERSIONS = Object.freeze([23, 24, 25, 26]);
export const MIGRATION_23 = "20261130153000_visibility_durable_settlement";
export const MIGRATION_24 = "20261201120000_technical_report_persistence";
export const MIGRATION_25 = "20261202120000_website_capacity_reservation";
export const MIGRATION_26 = "20261217120000_monitoring_recovery_review_workspace_key";
export const MIGRATION_23_SHA_LF = "d3edf271a0070f30f77ee7e7c1e2caed344c7fb9cc22aabcd2e4d04e2d999ebd";
export const MIGRATION_23_SHA_CRLF = "87c99739219335e8b01ef6c6e8a71d53e377989ba5022de1ddf86a4d08215c70";
export const MIGRATION_24_SHA_LF = "5b73b630bbffc409d4aa814a5c822edb3132029310a2f816bee51dd70bf30db5";
export const MIGRATION_24_SHA_CRLF = "078ba6ce78ac63ba8c7a45187ab7f9977fafba3bedf25105b2725a1a17a1b650";
export const MIGRATION_25_SHA_LF = "a7f640165b46d28dbd46b6d3678ef0660bf762c0af5079ff8694623c8e8ae1ad";
export const MIGRATION_25_SHA_CRLF = "b2e76086971312f6e9d4a4deff82d6c7fb9310037a0a22b3463ee5337ca2a997";
export const MIGRATION_26_SHA_LF = "0a8b3e273f2c853ad0c9b6b48664bdae4071113a998471ef48c149b4ac9d5c1c";
export const MIGRATION_26_SHA_CRLF = "697df883b5371ed93f462c436ab70505caf2da1a270d164c4a6df708591300c7";
export const MIGRATION_23_SHA = MIGRATION_23_SHA_CRLF;
export const MIGRATION_24_SHA = MIGRATION_24_SHA_CRLF;
export const MIGRATION_25_SHA = MIGRATION_25_SHA_CRLF;
export const MIGRATION_26_SHA = MIGRATION_26_SHA_LF;

export const APPROVED_MIGRATION_CHECKSUMS = Object.freeze({
  "20260812120000_phase3_persistent_intelligence": Object.freeze({
    lf: "f05dbffa152198797d137bbdc7fc12da1135b1be8e5cbf5d008263b33791e3fb",
    crlf: "b08cea3c04042ac02ad06556b77f065496fac4236d31041fd86daf45718a49ee",
  }),
  "20260813000000_phase6_monitoring": Object.freeze({
    lf: "4e58ff20c6a9511c7d7f3e239c74b2179df22a3f402e6047c722db9cfe0ba2f2",
    crlf: "1bd4399ee983c4d4bf31bb8a3f38ce2f70beca52be00937a1befe3e2e0696e43",
  }),
  "20260813010000_phase7_billing": Object.freeze({
    lf: "822cf602c0e10a9f973f9f52975295af0d3809b220053024a7d891d5a7d1486b",
    crlf: "280353232348a1963f2a8b5a5cf0e213762cff54abab3f72f8e73f77a69b9778",
  }),
  "20260813020000_phase71_usage_reservation": Object.freeze({
    lf: "17400bde8a7d91e4a6152633666210ef5298d3d5d277fdd8c0f59db2868862b8",
    crlf: "8c0a2cfa02d767cdb3db44a36dd532762e6505305d7beda17f7ab48bd6b04c3a",
  }),
  "20260818000000_phase_mcp_v1_api_keys": Object.freeze({
    lf: "d3f3a67d80c86e2b9b283de50af1be36a01ff48cb2c7302d8a59389b84d04b63",
    crlf: "c9d219593c47bddc35b32cb747e9c6deb69e2eff19d7319a093e4ef95903998b",
  }),
  "20260818220000_phase_mcp_v1_rate_buckets": Object.freeze({
    lf: "0a625b6f13a541c2145044264a5ecb2b0f7476d921f3b7eb671dc992fe6de4ed",
    crlf: "67c3ec3041a1e2bcad974d4851503cdaa2d6281a9ddde503ba7db5573fb333b4",
  }),
  "20260826120000_phase_g_fixes": Object.freeze({
    lf: "b47bba09253c22c1758bed9d954d9442bf28a3c8af40b4c7c873a53c4d2e1e2e",
    crlf: "6826c610d98a5a56bfe9fec794d0afd0349720dcef143689b68e4aba434927aa",
  }),
  "20260827100000_phase_f_webhook_applied": Object.freeze({
    lf: "06a2bba495fcb2c2c13b19678163fe46a9f27b93ee2354d20405317b2810740a",
    crlf: "91ffc79307c2edf59acb344f7bcf0d81b9e8f4e2f0ceb422599192348358e605",
  }),
  "20260830120000_phase_f1_paddle_event_ordering": Object.freeze({
    lf: "0bf3f7fdb325113333553198734ff0153fbad36e9ce07ef79f2bab23027adaef",
    crlf: "512c449e6fb6f3d81ad966b27c766167df4a174a49ab018317ad2cf4553e810d",
  }),
  "20260930193000_first_paid_conversion": Object.freeze({
    lf: "5e617803d807709d9ad1ce295a4172acfd60c132400bf81403d4653b2e03518a",
    crlf: "80bfc80ea2beea744a6ade13eff9afeaaaf8eb3546d8b90a92842de1a4242faf",
  }),
  "20260930210000_funnel_event": Object.freeze({
    lf: "996abcc5cef55a1c7f4393976790b547a9dc07097a0bcbe13c3f3b3165006f8f",
    crlf: "d1403c3bb5a8cce5498547e953f41781695564ff678d547ee053a0256c565cff",
  }),
  "20261025170000_visibility_usage_operation": Object.freeze({
    lf: "b42b33aa4b5b278af0e1c4e844339c0446fa8e05a06c4d4a13e88aa98214244e",
    crlf: "49de753b1874a2ecde9df168a0b5fd1906a2f89ba72691ad6d72bea90af73bb9",
  }),
  "20261025190000_visibility_recovery_review": Object.freeze({
    lf: "860a8f608994bb1a87a9316b0b010ea6124479d982b6c38e4bfcf298baceb610",
    crlf: "8ca3f8d52720d2089db28f5c9c75a7fecfbfc7317cd3c16fa5560feedc7cd77a",
  }),
  "20261025200000_visibility_recovery_review_constraints": Object.freeze({
    lf: "ce15244042acaa815806b3c86788827659c556f0e4615c92db41489abc607010",
    crlf: "393d53064dd500eb228a150aef4fe360a019c68c1accc666001ff70648387e66",
  }),
  "20261025210000_visibility_recovery_review_retention": Object.freeze({
    lf: "15ed029d237e3a896912b8fa0ccb85bc9ba7f096ef53006f3877343e10f99dec",
    crlf: "37c0eb22872456af335564b54b9004898a9a9b49e1d178b3d9ef8ba00526ccb7",
  }),
  "20261026000000_visibility_recovery_admin_grant": Object.freeze({
    lf: "760c3c70ae5e73048b32d6bd20f447b174d263160163dee43c76b5cdf9e7712a",
    crlf: "384a9aefbad0e2ccb8cecbeccb890322ec1590db878e3b09290a0407264e0b9c",
  }),
  "20261026010000_visibility_recovery_grant_audit": Object.freeze({
    lf: "d3abc4687011f1e6fbd2c3afb1584683ee73c96c07681f76dea22091c95ef55b",
    crlf: "e3cb107c1ab13a2fa213682c0f9a8b34b25231fc3961c75e9bd7774ffc083249",
  }),
  "20261120110000_ai_provider_budget": Object.freeze({
    lf: "82879bf80e829fc9aa1ced3bf4fef46eaf05ab0c91f6f3619261c9767bc7d788",
    crlf: "75789d5ebacb35c2de09ad9f43cfb90de0345ccc52973b26c4464890a7b9cb00",
  }),
  "20261129190000_report_email_verification": Object.freeze({
    lf: "49304491cf5f5e784244eaef3d3335440d1149c5a045e5902e451b12dfa2476a",
    crlf: "34f45a467752fd68d36d1fc02f93d55c2638ca5b8d0974d002171a0d8f766129",
  }),
  "20261129203000_request_rate_bucket": Object.freeze({
    lf: "e6c6e2ee607584fa09bd76d0b8552b4951f3d085601017c31ff82bc0aa810fe2",
    crlf: "716d4d56b903b1446adfaa06ae38e0997c1d2c7480f09e4a23fca18e247bc444",
  }),
  "20261129220000_monitoring_execution": Object.freeze({
    lf: "bf2312a5ba472b0ad263da668ec6eb9f194786fd12390d93bcde27e0cb73eaa3",
    crlf: "bf69a2a657ea3f5703e2d3c3655609f5c17a80c69e55016afd22280d5e981b11",
  }),
  "20261130093000_monitoring_recovery_review": Object.freeze({
    lf: "38a6e5622f187aa0b805efd7e4cf881cdca3bba93a6874d471143003a6f1f1bd",
    crlf: "074b0ad1c916c36c5fa63db86d356add879c49ef47fc3330e056792f98df824c",
  }),
  [MIGRATION_23]: Object.freeze({
    lf: MIGRATION_23_SHA_LF,
    crlf: MIGRATION_23_SHA_CRLF,
  }),
  [MIGRATION_24]: Object.freeze({
    lf: MIGRATION_24_SHA_LF,
    crlf: MIGRATION_24_SHA_CRLF,
  }),
  [MIGRATION_25]: Object.freeze({
    lf: MIGRATION_25_SHA_LF,
    crlf: MIGRATION_25_SHA_CRLF,
  }),
  [MIGRATION_26]: Object.freeze({
    lf: MIGRATION_26_SHA_LF,
    crlf: MIGRATION_26_SHA_CRLF,
  }),
});

export const APPROVED_MIGRATION_NAMES = Object.freeze(Object.keys(APPROVED_MIGRATION_CHECKSUMS));

function fail(message) {
  const error = new Error(message);
  error.code = "RC1_MIGRATION_CHECKSUM_REJECTED";
  throw error;
}

export function hashMigrationBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function approvedChecksumsFor(name) {
  const entry = APPROVED_MIGRATION_CHECKSUMS[name];
  if (!entry) fail(`Unknown migration: ${name}`);
  return entry;
}

export function isApprovedStoredChecksum(name, checksum) {
  const entry = APPROVED_MIGRATION_CHECKSUMS[name];
  return Boolean(entry && (checksum === entry.lf || checksum === entry.crlf));
}

export function assertApprovedStoredChecksum(name, checksum) {
  if (!isApprovedStoredChecksum(name, checksum)) fail(`Rejected stored migration checksum: ${name}`);
  return checksum;
}

function assertPureLf(name, text) {
  if (text.includes("\r")) fail(`Rejected mixed line endings: ${name}`);
}

function assertPureCrlf(name, text) {
  if (/(?:^|[^\r])\n/.test(text) || /\r(?!\n)/.test(text)) fail(`Rejected mixed line endings: ${name}`);
}

export function assertApprovedMigrationBytes(name, bytes) {
  const entry = approvedChecksumsFor(name);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const digest = hashMigrationBytes(buffer);
  if (digest !== entry.lf && digest !== entry.crlf) fail(`Rejected migration checksum: ${name}`);
  const text = buffer.toString("utf8");
  if (digest === entry.lf) {
    assertPureLf(name, text);
    if (hashMigrationBytes(Buffer.from(text.replaceAll("\n", "\r\n"), "utf8")) !== entry.crlf) {
      fail(`Rejected line-ending round-trip: ${name}`);
    }
    return { name, digest, lineEnding: "lf" };
  }
  assertPureCrlf(name, text);
  if (hashMigrationBytes(Buffer.from(text.replaceAll("\r\n", "\n"), "utf8")) !== entry.lf) {
    fail(`Rejected line-ending round-trip: ${name}`);
  }
  return { name, digest, lineEnding: "crlf" };
}

function migrationDirectories(root) {
  const names = [];
  for (const entry of readdirSync(root)) {
    const directory = path.join(root, entry);
    if (!statSync(directory).isDirectory()) continue;
    names.push(entry);
  }
  return names.sort();
}

export function readApprovedMigrationInventory(root = path.resolve("prisma/migrations")) {
  const names = migrationDirectories(root);
  const expected = [...APPROVED_MIGRATION_NAMES].sort();
  if (names.length !== expected.length) fail("Rejected migration inventory.");
  for (let index = 0; index < expected.length; index += 1) {
    if (names[index] !== expected[index]) fail("Rejected unexpected migration file.");
  }
  const checksums = new Map();
  for (const name of names) {
    const file = path.join(root, name, "migration.sql");
    const result = assertApprovedMigrationBytes(name, readFileSync(file));
    checksums.set(name, result.digest);
  }
  return checksums;
}
