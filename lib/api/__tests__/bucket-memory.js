import { parseUtcTimestamp } from "../../db/utc-timestamp.js";

/**
 * In-test stand-in for the RequestRateBucket upsert. Not used in production.
 */
export function requestRateQueryRaw(rows) {
  return async function queryRaw(strings, ...values) {
    const sql = Array.isArray(strings) ? strings.join("") : "";
    if (sql.includes("to_regclass")) return [{ name: null }];
    if (sql.includes("_prisma_migrations")) return [];
    if (sql.includes("WebsiteCapacityReservation")) {
      const error = new Error('relation "WebsiteCapacityReservation" does not exist');
      error.code = "42P01";
      throw error;
    }
    if (!sql.includes('INSERT INTO "RequestRateBucket"') || !sql.includes("ON CONFLICT") || !sql.includes('"count" <')) {
      throw new Error("unexpected query");
    }
    const [id, keyHash, action, windowStart, limit] = values;
    if (!/^[a-f0-9]{64}$/.test(String(keyHash))) throw new Error("raw identity stored");
    const start = parseUtcTimestamp(windowStart).getTime();
    let row = rows.find((item) => item.keyHash === keyHash && item.action === action && item.windowStart === start);
    if (!row) {
      row = { id, keyHash, action, windowStart: start, count: 1 };
      rows.push(row);
      return [{ count: 1 }];
    }
    if (row.count >= limit) return [];
    row.count += 1;
    return [{ count: row.count }];
  };
}

export function rateBucketDb({ fail = false } = {}) {
  const rows = [];
  return {
    rows,
    $queryRaw: fail
      ? async () => {
          throw new Error("database unavailable");
        }
      : requestRateQueryRaw(rows),
  };
}
