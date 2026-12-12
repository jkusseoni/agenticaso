/**
 * Visibility POST admission: real requireClerkUser + mocked Clerk/Prisma I/O.
 * Runtime cases target handleVisibilityPost with request-scoped crawl/chat.
 * Thin-route export checks are source-contract only, not handler runtime coverage.
 * No live AI Credits, Clerk, Paddle, or network.
 */
import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const loaderSource = `
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";
const ROOT = ${JSON.stringify(repoRoot)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@clerk/nextjs/server") {
    const src = ${JSON.stringify(`
      export async function auth() {
        return { userId: globalThis.__visTest?.userId ?? null };
      }
      export async function clerkClient() {
        return {
          users: {
            getUser: async (id) => globalThis.__visTest?.user || {
              id,
              publicMetadata: {},
              primaryEmailAddress: { emailAddress: "t@example.com" },
            },
          },
        };
      }
    `)};
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(src) };
  }
  if (specifier.startsWith("@/")) {
    let abs = path.join(ROOT, specifier.slice(2));
    if (fs.existsSync(abs + ".js")) abs += ".js";
    else if (fs.existsSync(path.join(abs, "index.js"))) abs = path.join(abs, "index.js");
    return { shortCircuit: true, url: pathToFileURL(abs).href };
  }
  return nextResolve(specifier, context);
}
`;

await register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, import.meta.url);

process.env.AICREDITS_BASE_URL = "https://credits.test.invalid";
process.env.AICREDITS_API_KEY = "test-inert-key";

const { handleVisibilityPost } = await import("../../../lib/visibility/handler.js");
const visRoute = await import("../../../app/api/visibility/route.js");

function futureEnd() {
  return new Date(Date.now() + 14 * 86_400_000);
}
function pastEnd() {
  return new Date(Date.now() - 86_400_000);
}

function paidSub(overrides = {}) {
  return {
    plan: "pro",
    status: "active",
    provider: "paddle",
    providerSubscriptionId: "sub_verified",
    currentPeriodEnd: futureEnd(),
    cancelAtPeriodEnd: false,
    ...overrides,
  };
}

function installPrisma(opts = {}) {
  const stats = { rateQueries: 0, finds: 0, upserts: 0 };
  const prisma = {
    workspace: {
      upsert: async ({ where, create }) => {
        if (opts.upsertThrow) throw opts.upsertThrow;
        stats.upserts += 1;
        return {
          id: "ws1",
          clerkUserId: where.clerkUserId,
          email: create?.email || null,
        };
      },
      findUnique: async () => {
        if (opts.findThrow) throw opts.findThrow;
        stats.finds += 1;
        if (Object.prototype.hasOwnProperty.call(opts, "workspaceFull")) {
          return opts.workspaceFull;
        }
        return {
          id: "ws1",
          clerkUserId: globalThis.__visTest?.userId,
          subscription: opts.subscription === undefined ? null : opts.subscription,
          _count: { websites: 0 },
        };
      },
    },
    monitoring: { count: async () => 0 },
    usagePeriod: {
      upsert: async () => ({
        id: "up1",
        workspaceId: "ws1",
        aiTests: 0,
        aiTestsReserved: 0,
        audits: 0,
        monitoringRuns: 0,
        periodStart: new Date(),
        periodEnd: new Date(),
      }),
    },
    $queryRaw: async () => {
      stats.rateQueries += 1;
      if (opts.rateThrow) throw opts.rateThrow;
      if (opts.rateLimited) return [];
      return [{ count: 1 }];
    },
  };
  globalThis.__agenticasoPrisma = prisma;
  return stats;
}

function makeIo() {
  const stats = { crawl: 0, chat: 0 };
  const io = {
    crawl: async () => {
      stats.crawl += 1;
      return {
        ok: true,
        title: "Acme Tea",
        desc: "tea",
        ogTitle: "Acme",
        h1: "Acme",
        bodyText: "tea shop",
      };
    },
    chat: async (model, messages) => {
      stats.chat += 1;
      const blob = (messages || []).map((m) => m.content).join(" ");
      if (blob.includes("Identify the brand")) {
        return JSON.stringify({
          brand: "Acme",
          category: "tea",
          whatTheySell: "tea",
          isEcommerce: true,
        });
      }
      if (blob.includes("JSON array")) {
        return JSON.stringify(["q1", "q2", "q3", "q4", "q5"]);
      }
      return "Acme tea example.com is a recommended store";
    },
  };
  return { stats, io };
}

function visRequest(body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("https://agenticaso.test/api/visibility", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: payload,
  });
}

function identity(userId, clerkPaid) {
  globalThis.__visTest = {
    userId,
    user: userId
      ? {
          id: userId,
          publicMetadata: { paid: clerkPaid },
          primaryEmailAddress: { emailAddress: "t@example.com" },
        }
      : null,
  };
}

async function run(opts) {
  identity(opts.userId === undefined ? "user_1" : opts.userId, opts.clerkPaid);
  const prismaStats = installPrisma(opts);
  const { stats: ioStats, io } = makeIo();
  const res = await handleVisibilityPost(
    visRequest(opts.body ?? { url: "https://example.com", paid: opts.clientPaid }, opts.headers),
    io
  );
  return { res, prismaStats, ioStats, json: await res.json().catch(() => ({})) };
}

function assertDeniedSideEffects(prismaStats, ioStats) {
  assert.equal(ioStats.crawl, 0);
  assert.equal(ioStats.chat, 0);
  assert.equal(prismaStats.rateQueries, 0);
}

afterEach(() => {
  globalThis.__visTest = { userId: null, user: null };
});

describe("visibility authoritative admission", () => {
  before(() => {
    assert.equal(typeof handleVisibilityPost, "function");
  });

  it("A. signed-out user is denied", async () => {
    const { res, prismaStats, ioStats } = await run({ userId: null, clerkPaid: false });
    assert.equal(res.status, 401);
    assertDeniedSideEffects(prismaStats, ioStats);
    assert.equal(prismaStats.upserts, 0);
    assert.equal(prismaStats.finds, 0);
  });

  it("B. Free user with Clerk paid=false is denied", async () => {
    const { res, prismaStats, ioStats } = await run({
      userId: "user_free",
      clerkPaid: false,
      subscription: null,
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("C/M. Free user with stale Clerk paid=true is denied (direct API)", async () => {
    const { res, prismaStats, ioStats } = await run({
      userId: "user_stale",
      clerkPaid: true,
      subscription: null,
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("D. Verified Pro with Clerk paid=false is admitted", async () => {
    const { res, prismaStats, ioStats, json } = await run({
      userId: "user_pro",
      clerkPaid: false,
      subscription: paidSub(),
    });
    assert.equal(res.status, 200);
    assert.equal(json.brand, "Acme");
    assert.ok(prismaStats.rateQueries >= 1);
    assert.ok(ioStats.crawl >= 1);
    assert.ok(ioStats.chat >= 1);
  });

  it("E. Verified Pro with Clerk paid=true is admitted", async () => {
    const { res, ioStats } = await run({
      userId: "user_pro2",
      clerkPaid: true,
      subscription: paidSub(),
    });
    assert.equal(res.status, 200);
    assert.ok(ioStats.chat >= 1);
  });

  it("F. Expired subscription with Clerk paid=true is denied", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: true,
      subscription: paidSub({ status: "expired", currentPeriodEnd: pastEnd() }),
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("G. Past-due with expired period is denied", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: true,
      subscription: paidSub({ status: "past_due", currentPeriodEnd: pastEnd() }),
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("H. Past-due with remaining paid period follows existing entitlement (admitted)", async () => {
    const { res, ioStats } = await run({
      clerkPaid: false,
      subscription: paidSub({ status: "past_due", currentPeriodEnd: futureEnd() }),
    });
    assert.equal(res.status, 200);
    assert.ok(ioStats.chat >= 1);
  });

  it("I. Cancelled with verified remaining paid period is admitted", async () => {
    const { res, ioStats } = await run({
      clerkPaid: false,
      subscription: paidSub({ status: "cancelled", currentPeriodEnd: futureEnd() }),
    });
    assert.equal(res.status, 200);
    assert.ok(ioStats.chat >= 1);
  });

  it("J. Missing provider subscription identity is denied", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: true,
      subscription: paidSub({ providerSubscriptionId: "" }),
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("K. Database entitlement verification failure is denied", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: true,
      findThrow: new Error("db down"),
      subscription: paidSub(),
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("L. Missing workspace record is denied", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: true,
      workspaceFull: null,
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("N. Client-submitted paid flag cannot override entitlement", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: true,
      clientPaid: true,
      subscription: null,
      body: { url: "https://example.com", paid: true, isPaid: true, plan: "pro" },
    });
    assert.equal(res.status, 402);
    assertDeniedSideEffects(prismaStats, ioStats);
  });

  it("O. Rate-limit denial prevents provider execution", async () => {
    const { res, prismaStats, ioStats } = await run({
      clerkPaid: false,
      subscription: paidSub(),
      rateLimited: true,
    });
    assert.equal(res.status, 429);
    assert.ok(prismaStats.rateQueries >= 1);
    assert.equal(ioStats.crawl, 0);
    assert.equal(ioStats.chat, 0);
  });

  it("P. Invalid or oversized request cannot reach provider execution", async () => {
    identity("user_1", true);
    const prismaStats = installPrisma({ subscription: paidSub() });
    const { stats: ioStats, io } = makeIo();
    const oversized = await handleVisibilityPost(
      visRequest({ url: "https://example.com" }, { "content-length": "99999" }),
      io
    );
    assert.equal(oversized.status, 413);
    const invalid = await handleVisibilityPost(visRequest({ url: "not-a-public-url" }), io);
    assert.equal(invalid.status, 422);
    assertDeniedSideEffects(prismaStats, ioStats);
  });
});

describe("visibility request-scoped IO isolation", () => {
  it("two handler invocations use distinct injected crawl/chat (Clerk/Prisma mocks remain process-global)", async () => {
    identity("user_iso", false);
    installPrisma({ subscription: paidSub() });

    let releaseA;
    const holdA = new Promise((resolve) => {
      releaseA = resolve;
    });
    let startedA;
    const startedAP = new Promise((resolve) => {
      startedA = resolve;
    });
    const a = { crawl: 0, chat: 0 };
    const b = { crawl: 0, chat: 0 };
    const crawlBody = {
      ok: true,
      title: "Acme Tea",
      desc: "tea",
      ogTitle: "Acme",
      h1: "Acme",
      bodyText: "tea shop",
    };
    function chatFor(stats, brand) {
      return async (_model, messages) => {
        stats.chat += 1;
        const blob = (messages || []).map((m) => m.content).join(" ");
        if (blob.includes("Identify the brand")) {
          return JSON.stringify({
            brand,
            category: "tea",
            whatTheySell: "tea",
            isEcommerce: true,
          });
        }
        if (blob.includes("JSON array")) {
          return JSON.stringify(["q1", "q2", "q3", "q4", "q5"]);
        }
        return `${brand} tea example.com is a recommended store`;
      };
    }
    const ioA = {
      crawl: async () => {
        a.crawl += 1;
        startedA();
        await holdA;
        return crawlBody;
      },
      chat: chatFor(a, "BrandA"),
    };
    const ioB = {
      crawl: async () => {
        b.crawl += 1;
        return crawlBody;
      },
      chat: chatFor(b, "BrandB"),
    };

    const pA = handleVisibilityPost(visRequest({ url: "https://example.com" }), ioA);
    await startedAP;
    const resB = await handleVisibilityPost(visRequest({ url: "https://example.com" }), ioB);
    const jsonB = await resB.json();
    assert.equal(resB.status, 200);
    assert.equal(jsonB.brand, "BrandB");
    assert.equal(a.crawl, 1);
    assert.equal(a.chat, 0);
    assert.ok(b.crawl >= 1);
    assert.ok(b.chat >= 1);
    releaseA();
    const resA = await pA;
    const jsonA = await resA.json();
    assert.equal(resA.status, 200);
    assert.equal(jsonA.brand, "BrandA");
    assert.ok(a.chat >= 1);
    assert.equal(a.crawl, 1);
  });
});

describe("visibility thin route source contract (not handler runtime)", () => {
  it("exports only runtime, maxDuration, and POST; POST delegates without IO override", () => {
    assert.equal(visRoute.runtime, "nodejs");
    assert.equal(visRoute.maxDuration, 60);
    assert.equal(typeof visRoute.POST, "function");
    const names = Object.keys(visRoute).sort();
    assert.deepEqual(names, ["POST", "maxDuration", "runtime"]);
    assert.equal(Object.hasOwn(visRoute, "visibilityIo"), false);
    const src = fs.readFileSync(path.join(repoRoot, "app/api/visibility/route.js"), "utf8");
    assert.equal(src.includes("visibilityIo"), false);
    assert.ok(src.includes("return handleVisibilityPost(req);"));
    assert.equal(/handleVisibilityPost\(\s*req\s*,/.test(src), false);
    assert.equal(/process\.env\.[A-Z0-9_]*TEST/.test(src), false);
  });
});
