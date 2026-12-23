import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunReport } from "../src/domain.js";
import { runMigrations, type Database } from "../src/database.js";
import { PostgresRunStore } from "../src/run-store.js";
import { embeddedPostgresAvailable, startEmbeddedPostgres, type EmbeddedPostgresContext } from "./embedded-postgres.js";

(embeddedPostgresAvailable ? describe.sequential : describe.skip)("PostgresRunStore revisions", () => {
  let context: EmbeddedPostgresContext;
  let database: Database;
  let store: PostgresRunStore;

  beforeAll(async () => {
    context = await startEmbeddedPostgres({
      prefix: "esure-run-revisions-",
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

  it("keeps interleaved reader revisions independent within one store", async () => {
    const run = report();
    await store.create(run);
    const readerA = await store.getVersioned(run.id);
    const readerB = await store.getVersioned(run.id);
    expect(readerA?.revision).toBe(0);
    expect(readerB?.revision).toBe(0);
    expect(await store.get(run.id)).not.toHaveProperty("revision");

    await store.update(run.id, { status: "running" }, readerA!.revision);
    await expect(store.update(run.id, { status: "passed" }, readerB!.revision)).rejects.toThrow(
      /was modified by another writer/,
    );
    expect((await store.getVersioned(run.id))?.revision).toBe(1);
  });
});

function report(): RunReport {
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
  };
}