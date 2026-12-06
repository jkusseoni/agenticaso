import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ENVIRONMENT_CONTRACT, assertEnvironmentContract } from "../environment-contract.js";

test("the environment contract keeps secrets server-only", () => {
  assert.deepEqual(assertEnvironmentContract(), []);
  const names = new Set(ENVIRONMENT_CONTRACT.map((item) => item.name));
  for (const required of ["DATABASE_URL", "CLERK_SECRET_KEY", "PADDLE_API_KEY", "CRON_SECRET", "GEMINI_API_KEY", "NEXT_PUBLIC_SITE_URL"]) {
    assert.equal(names.has(required), true);
  }
  const example = readFileSync(".env.example", "utf8");
  assert.equal(example.includes("postgresql://USER:PASSWORD@"), true);
  assert.equal(/sk_live_[A-Za-z0-9]{8,}/.test(example), false);
  assert.equal(example.includes("GEMINI_MODEL"), true);
  const loader = readFileSync("lib/testing/clerk-test-stub.mjs", "utf8");
  assert.equal(readFileSync("app/api/visibility/v2/route.js", "utf8").includes("clerk-test-stub"), false);
  assert.equal(loader.includes("export async function auth"), true);
  assert.equal(
    readFileSync("lib/testing/register-next-route-loader.mjs", "utf8").includes("cannot run in production"),
    true,
  );
});

test("the Next.js route test loader refuses production", () => {
  const result = spawnSync(process.execPath, [
    "--import",
    "./lib/testing/register-next-route-loader.mjs",
    "-e",
    "",
  ], {
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "production" },
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /cannot run in production/);
});
