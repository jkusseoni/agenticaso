import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  extractImportSpecifiers,
  walkClientImportGraph,
} from "../client-import-graph.js";

const FORBIDDEN_SPECIFIERS = [
  "node:dns",
  "node:dns/promises",
  "node:fs",
  "node:fs/promises",
  "node:net",
  "node:tls",
  "node:crypto",
  "node:http",
  "node:https",
  "node:child_process",
  "node:os",
  "node:path",
  "node:url",
  "@prisma/client",
  "prisma",
  "pg",
  "server-only",
];

const FORBIDDEN_FILES = [
  "lib/scan/safe-fetch.js",
  "lib/ai/audit.js",
  "lib/ai/aicredits.js",
  "lib/ai/provider-budget.js",
  "lib/ai/run-provider.js",
  "lib/db/website-capacity.js",
  "lib/db/prisma.js",
  "lib/db/persist.js",
  "lib/monitoring/execution.js",
  "lib/billing/visibility-reservation.js",
  "lib/billing/visibility-durable.js",
  "lib/billing/gates.js",
  "lib/billing/entitlements.js",
];

const SECRET_ENV = [
  "DATABASE_URL",
  "CLERK_SECRET_KEY",
  "PADDLE_API_KEY",
  "PADDLE_WEBHOOK_SECRET",
  "RESEND_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "MCP_KEY_PEPPER",
];

function assertClientSafe(graph) {
  const nodeSpecifiers = graph.specifiers.filter((spec) => spec.startsWith("node:"));
  assert.deepEqual(nodeSpecifiers, [], `${graph.entry} reached Node builtins`);
  const forbiddenSpecs = graph.specifiers.filter((spec) => FORBIDDEN_SPECIFIERS.includes(spec));
  assert.deepEqual(forbiddenSpecs, [], `${graph.entry} reached forbidden specifiers`);
  const forbiddenFiles = graph.files.filter((file) => FORBIDDEN_FILES.includes(file));
  assert.deepEqual(forbiddenFiles, [], `${graph.entry} reached server-only modules`);
  for (const file of graph.files) {
    const source = readFileSync(file, "utf8");
    for (const name of SECRET_ENV) {
      assert.equal(
        source.includes(`process.env.${name}`),
        false,
        `${file} must not read ${name}`,
      );
    }
  }
}

describe("dashboard client import boundary", () => {
  it("does not reach Prisma, DNS, capacity, execution, or audit from the dashboard", () => {
    const graph = walkClientImportGraph("app/dashboard/page.js");
    assert.equal(graph.files.includes("app/dashboard/page.js"), true);
    assert.equal(graph.files.includes("lib/monitoring/attempt-key.js"), true);
    assert.equal(graph.files.includes("lib/monitoring/attempt-identity.js"), true);
    assert.equal(graph.files.includes("lib/monitoring/customer-status.js"), true);
    assertClientSafe(graph);
  });

  it("does not reach Prisma or Node-only modules from the homepage client", () => {
    const graph = walkClientImportGraph("app/page.js");
    assert.equal(graph.files.includes("app/page.js"), true);
    assertClientSafe(graph);
  });

  it("keeps extracted client-safe modules free of server imports", () => {
    for (const file of [
      "lib/scan/store-url.js",
      "lib/monitoring/attempt-identity.js",
      "lib/monitoring/attempt-key.js",
      "lib/monitoring/customer-status.js",
    ]) {
      const specs = extractImportSpecifiers(readFileSync(file, "utf8"));
      assert.equal(specs.some((spec) => spec.startsWith("node:") || FORBIDDEN_SPECIFIERS.includes(spec)), false, file);
      assert.equal(specs.some((spec) => spec.includes("execution.js") || spec.includes("audit.js") || spec.includes("safe-fetch")), false, file);
    }
  });
});
