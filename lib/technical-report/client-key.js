const STORAGE_PREFIX = "agenticaso.technical-report.";

export function technicalRequestStorageKey(accountId) {
  return `${STORAGE_PREFIX}${accountId || "signed-out"}`;
}

function readMap(storage, accountId) {
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(technicalRequestStorageKey(accountId)) || "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    if (typeof parsed.idempotencyKey === "string" && typeof parsed.sourceUrl === "string") {
      return { [parsed.sourceUrl]: { idempotencyKey: parsed.idempotencyKey, status: parsed.status || "open" } };
    }
    return parsed;
  } catch {
    return {};
  }
}

function writeMap(storage, accountId, map) {
  storage?.setItem(technicalRequestStorageKey(accountId), JSON.stringify(map));
}

function entry(sourceUrl, record) {
  if (!record || typeof record.idempotencyKey !== "string") return null;
  return { sourceUrl, idempotencyKey: record.idempotencyKey, status: record.status || "open" };
}

export function loadTechnicalRequest(storage, accountId, sourceUrl) {
  if (!sourceUrl) return null;
  return entry(sourceUrl, readMap(storage, accountId)[sourceUrl]);
}

export function startTechnicalRequest(storage, accountId, sourceUrl, mint) {
  const map = readMap(storage, accountId);
  const existing = entry(sourceUrl, map[sourceUrl]);
  if (existing) return existing;
  const record = { idempotencyKey: mint(), status: "open" };
  map[sourceUrl] = record;
  writeMap(storage, accountId, map);
  return entry(sourceUrl, record);
}

export function markTechnicalRequest(storage, accountId, sourceUrl, status) {
  const map = readMap(storage, accountId);
  if (!map[sourceUrl]) return null;
  map[sourceUrl] = { ...map[sourceUrl], status };
  writeMap(storage, accountId, map);
  return entry(sourceUrl, map[sourceUrl]);
}

export function renewTechnicalRequest(storage, accountId, sourceUrl, mint) {
  const map = readMap(storage, accountId);
  const existing = entry(sourceUrl, map[sourceUrl]);
  if (existing && existing.status !== "saved" && existing.status !== "exhausted") return { ...existing, replaced: false };
  const record = { idempotencyKey: mint(), status: "open" };
  map[sourceUrl] = record;
  writeMap(storage, accountId, map);
  return { ...entry(sourceUrl, record), replaced: true };
}

export function clearTechnicalRequest(storage, accountId, sourceUrl = null) {
  if (!sourceUrl) {
    storage?.removeItem(technicalRequestStorageKey(accountId));
    return;
  }
  const map = readMap(storage, accountId);
  delete map[sourceUrl];
  writeMap(storage, accountId, map);
}
