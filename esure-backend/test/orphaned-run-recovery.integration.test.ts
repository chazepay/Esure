import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunReport } from "../src/domain.js";
import { runMigrations, type Database } from "../src/database.js";
import { PostgresRunStore } from "../src/run-store.js";
import { embeddedPostgresAvailable, startEmbeddedPostgres, type EmbeddedPostgresContext } from "./embedded-postgres.js";

(embeddedPostgresAvailable ? describe.sequential : describe.skip)("orphaned persisted run recovery", () => {
  let context: EmbeddedPostgresContext;
  let database: Database;
  let store: PostgresRunStore;

  beforeAll(async () => {
    context = await startEmbeddedPostgres({
      prefix: "esure-orphan-recovery-",
      setup: async ({ database: db }) => {
        database = db;
        const roles = await readFile(fileURLToPath(new URL("../database/bootstrap-roles.sql", import.meta.url)), "utf8");
        await database.query(roles);
        await runMigrations(database, fileURLToPath(new URL("../migrations", import.meta.url)));
        store = new PostgresRunStore(database, 60_000);
      },
    });
    database = context.database;
  }, 60_000);

  afterAll(async () => {
    await context?.stop();
  }, 30_000);

  it("dry-runs stale reports, excludes recent active reports, and is repeatable", async () => {
    const stale = report({ createdAt: new Date(Date.now() - 120_000).toISOString() });
    const active = report({ createdAt: new Date().toISOString() });
    const terminal = report({ status: "passed", completedAt: new Date().toISOString() });
    await store.create(stale);
    await store.create(active);
    await store.create(terminal);

    expect(await store.markOrphaned(60_000, { dryRun: true })).toBe(1);
    expect(await store.get(stale.id)).toMatchObject({ status: "running" });
    expect(await store.get(stale.id)).not.toHaveProperty("completedAt");
    expect(await store.get(active.id)).toEqual(active);
    expect(await store.get(terminal.id)).toEqual(terminal);

    expect(await store.markOrphaned(60_000)).toBe(1);
    expect(await store.get(stale.id)).toMatchObject({
      status: "failed",
      error: { code: "ORPHANED_RUN", retryable: false },
    });
    expect(await store.markOrphaned(60_000)).toBe(0);
    expect(await store.get(active.id)).toEqual(active);
  });
});

function report(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: randomUUID(),
    scenarioId: "integration-scenario",
    scenarioVersion: 1,
    scenarioSchemaVersion: 1,
    scenarioContentHash: "sha256:integration",
    network: "testnet",
    status: "running",
    createdAt: new Date().toISOString(),
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
    ...overrides,
  };
}