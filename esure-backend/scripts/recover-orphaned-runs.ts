/**
 * Operator-invoked recovery for persisted orphaned run reports (issue #407).
 *
 * Usage:
 *   npm run recover:orphaned-runs -- [--age-ms=N] [--apply]
 *
 * The default is a read-only dry-run with a one-hour age threshold. Mutation
 * requires the explicit --apply flag and only marks reports failed; execution
 * and transaction replay are never started by this command.
 */
import { loadConfig } from "../src/config.js";
import { Database } from "../src/database.js";
import { PostgresRunStore } from "../src/run-store.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const dryRun = args.includes("--dry-run");
const ageArg = args.find((arg) => arg.startsWith("--age-ms="));
const ageThresholdMs = ageArg ? Number(ageArg.slice("--age-ms=".length)) : 3_600_000;
const unknownArgs = args.filter((arg) => arg !== "--apply" && arg !== "--dry-run" && !arg.startsWith("--age-ms="));

if (unknownArgs.length > 0 || (apply && dryRun)) {
  console.error("Usage: npm run recover:orphaned-runs -- [--age-ms=N] [--dry-run | --apply]");
  process.exit(2);
}
if (!Number.isSafeInteger(ageThresholdMs) || ageThresholdMs < 1) {
  console.error("--age-ms must be a positive safe integer.");
  process.exit(2);
}

let database: Database | undefined;
try {
  const config = loadConfig({ ...process.env, PERSISTENCE_MODE: "published" });
  if (ageThresholdMs < config.runTimeoutMs) {
    throw new Error(`--age-ms must be at least RUN_TIMEOUT_MS (${config.runTimeoutMs}).`);
  }
  database = new Database(config);
  const store = new PostgresRunStore(database, config.runRetentionMs);
  const count = await store.markOrphaned(ageThresholdMs, { dryRun: !apply });
  const verb = apply ? "marked interrupted" : "eligible for interruption";
  console.log(`${count} persisted run report(s) ${verb}.`);
  process.exitCode = 0;
} catch (error) {
  console.error(`recover-orphaned-runs failed: ${redactConnectionDetails(error instanceof Error ? error.message : String(error))}`);
  process.exitCode = 2;
} finally {
  await database?.close();
}

function redactConnectionDetails(message: string): string {
  return message.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_CONNECTION_STRING]");
}