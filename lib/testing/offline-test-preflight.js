import { existsSync, readFileSync } from "node:fs";

export function referencedTestFiles(command) {
  const match = String(command || "").match(/(?:^|&&\s*)node --test\s+(.+)$/s);
  if (!match) throw new Error("The offline test command does not name test files.");
  return match[1].trim().split(/\s+/).filter(Boolean);
}

export function missingTestFiles(files, exists = existsSync) {
  return files.filter((file) => !exists(file));
}

export function assertOfflineTestFiles(command, exists = existsSync) {
  const files = referencedTestFiles(command);
  const missing = missingTestFiles(files, exists);
  if (missing.length > 0) {
    const error = new Error(`Missing test file: ${missing.join(", ")}`);
    error.missing = missing;
    throw error;
  }
  return files;
}

if (process.argv[1] && process.argv[1].endsWith("offline-test-preflight.js")) {
  const command = JSON.parse(readFileSync("package.json", "utf8")).scripts.test;
  try {
    const files = assertOfflineTestFiles(command);
    console.log(`Offline test files: ${files.length}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
