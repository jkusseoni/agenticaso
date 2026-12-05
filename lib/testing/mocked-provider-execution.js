/**
 * Enable AI_PROVIDER_EXECUTION for mocked-provider tests only.
 * Always pairs the flag with RC1_FAKE_PROVIDER_ONLY=1.
 * Restores every modified environment variable. Never sets provider credentials.
 */

const FLAG = "AI_PROVIDER_EXECUTION";
const KILL = "AI_PROVIDER_KILL_SWITCH";
const FAKE = "RC1_FAKE_PROVIDER_ONLY";
const MODIFIED = [FLAG, KILL, FAKE];

function restoreEnv(name, previous) {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

function assertTestOnly() {
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.NODE_ENV === "production") {
    throw new Error("mocked provider execution helper is test-only");
  }
}

export async function withMockedProviderExecution(run) {
  assertTestOnly();
  const previous = Object.fromEntries(MODIFIED.map((name) => [name, process.env[name]]));
  process.env[FLAG] = "enabled";
  process.env[FAKE] = "1";
  delete process.env[KILL];
  try {
    return await run();
  } finally {
    for (const name of MODIFIED) restoreEnv(name, previous[name]);
  }
}

/** Local budget handle for mocked-provider tests. Does not open a live scan row. */
export function mockedProviderScanBudget(scanId = "mock-scan") {
  return {
    ok: true,
    enabled: true,
    state: {
      scanId,
      day: "2026-12-05",
      config: { ok: true, enabled: true },
      db: { $transaction: async () => ({ ok: true }) },
    },
  };
}

export async function openMockedProviderScanBudget() {
  return mockedProviderScanBudget();
}
