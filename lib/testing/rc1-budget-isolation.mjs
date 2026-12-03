import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Test-only budget day. Production code still selects the UTC day and
 * enforces the stored ceilings. This wrapper rewrites that day parameter
 * on the isolated verification client so suites do not share or change
 * retained AiProviderSpendDay rows.
 */
const days = new AsyncLocalStorage();
const owned = new Set();
const stamp = Date.now() % 120;
let sequence = 0;

export function takeOwnedBudgetDay() {
  sequence += 1;
  const day = new Date(Date.UTC(2096, 0, stamp + sequence)).toISOString().slice(0, 10);
  if (!day.startsWith("2096-")) throw new Error("Rejected budget day.");
  owned.add(day);
  return day;
}

export function ownedBudgetDays() {
  return [...owned];
}

export function runWithOwnedBudgetDay(fn) {
  return days.run(takeOwnedBudgetDay(), fn);
}

function retarget(strings, values) {
  const day = days.getStore();
  if (!day) return values;
  const text = Array.isArray(strings) ? strings.join(" ") : "";
  if (!text.includes("AiProviderSpendDay") && !text.includes("AiProviderScanBudget")) return values;
  return values.map((value) => (
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? day : value
  ));
}

function isolateRaw(target, prop) {
  const original = target[prop].bind(target);
  return (strings, ...values) => original(strings, ...retarget(strings, values));
}

export function isolateProviderBudget(db) {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "$executeRaw" || prop === "$queryRaw") return isolateRaw(target, prop);
      if (prop === "$transaction" && typeof target.$transaction === "function") {
        const original = target.$transaction.bind(target);
        return (input, ...args) => (
          typeof input === "function"
            ? original((tx) => input(isolateProviderBudget(tx)), ...args)
            : original(input, ...args)
        );
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function deleteOwnedProviderBudgetDays(db) {
  const list = ownedBudgetDays();
  if (!list.length) return list;
  await db.aiProviderScanBudget.deleteMany({ where: { day: { in: list } } });
  await db.aiProviderSpendDay.deleteMany({ where: { day: { in: list } } });
  return list;
}
