import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { Database, migrationRollbackRehearsal } from "../src/database.js";

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../migrations");

if (process.argv.slice(2).some((argument) => argument === "--execute" || argument === "--apply")) {
  console.error("Rollback execution is operator-controlled and disabled by this rehearsal command.");
  process.exitCode = 2;
} else {
  const config = loadConfig({
    ...process.env,
    PERSISTENCE_MODE: "published",
    DATABASE_URL: process.env.DATABASE_MIGRATION_URL,
  });
  const database = new Database(config);
  try {
    const report = await migrationRollbackRehearsal(database, migrationsDir);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.safe ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Rollback rehearsal failed: ${message.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_CONNECTION_STRING]")}`);
    process.exitCode = 2;
  } finally {
    await database.close();
  }
}
