import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { reviewMigrationSql, schemaCatalogOptions, verifyProtectionCatalog } from "./migration-safety-gate.js";
import { SCHEMA_25_MIGRATION_COUNT } from "./migration-checksum.js";

function migrationFiles(root) {
  const files = [];
  for (const entry of readdirSync(root)) {
    const directory = path.join(root, entry);
    if (!statSync(directory).isDirectory()) continue;
    const file = path.join(directory, "migration.sql");
    files.push(file);
  }
  return files.sort();
}

function fail(violations) {
  console.error(violations.join("\n"));
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.includes("--migrations")) {
  const violations = [];
  for (const file of migrationFiles(path.resolve("prisma/migrations"))) {
    for (const violation of reviewMigrationSql(readFileSync(file, "utf8"))) {
      violations.push(`${path.basename(path.dirname(file))}: ${violation}`);
    }
  }
  if (violations.length > 0) fail(violations);
  console.log(`Reviewed ${migrationFiles(path.resolve("prisma/migrations")).length} migration files.`);
}

if (args.includes("--sql")) {
  const file = args[args.indexOf("--sql") + 1];
  if (!file) fail(["Missing SQL file."]);
  const violations = reviewMigrationSql(readFileSync(file, "utf8"));
  if (violations.length > 0) fail(violations);
  console.log("Reviewed SQL file.");
}

if (args.includes("--catalog")) {
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient();
  try {
    const catalog = await verifyProtectionCatalog(db, schemaCatalogOptions(SCHEMA_25_MIGRATION_COUNT));
    console.log(JSON.stringify(catalog, null, 2));
  } finally {
    await db.$disconnect();
  }
}
