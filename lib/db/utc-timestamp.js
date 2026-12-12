const UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3})$/;

/**
 * UTC wall-clock text for a PostgreSQL `timestamp without time zone` column.
 * Prisma sends a JavaScript Date as timestamptz, which would store the
 * session-local clock. This text is the canonical UTC representation.
 */
export function utcTimestamp(value) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Invalid UTC timestamp");
  }
  return value.toISOString().replace("T", " ").replace("Z", "");
}

export function parseUtcTimestamp(value) {
  if (value instanceof Date) return value;
  const match = UTC_TIMESTAMP.exec(String(value));
  if (!match) throw new TypeError("Invalid UTC timestamp text");
  return new Date(`${match[1]}T${match[2]}Z`);
}
