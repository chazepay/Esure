import { describe, expect, it } from "vitest";
import type { RunReport } from "../src/domain.js";
import { InMemoryRunStore } from "../src/run-store.js";
import { OptimisticConcurrencyError } from "../src/errors.js";

describe("InMemoryRunStore resource bounds", () => {
  it("expires terminal runs after the retention window", () => {
    let now = Date.parse("2026-08-09T00:00:00.000Z");
    const store = new InMemoryRunStore(10, 1_000, () => now);
    store.create(run("old", "passed", new Date(now).toISOString()));
    now += 1_001;
    expect(store.get("old")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("evicts terminal runs but never active runs when bounded", () => {
    const store = new InMemoryRunStore(2, 60_000);
    store.create(run("active", "running"));
    store.create(run("finished", "passed", new Date().toISOString()));
    store.create(run("new", "requested"));
    expect(store.get("active")).toBeDefined();
    expect(store.get("finished")).toBeUndefined();
    expect(store.get("new")).toBeDefined();
  });
});

// issue #219 — markOrphaned tests are in postgres-run-store.integration.test.ts
// (they require an actual database to verify WHERE clause + RETURNING semantics).
// The tests below cover the InMemoryRunStore version boundary behaviour that
// backs the same interface contract.

// issue #218 — explicit revision tokens
describe("InMemoryRunStore — explicit revision tokens (issue #218)", () => {
  it("rejects stale revisions from interleaved readers", () => {
    const store = new InMemoryRunStore();
    store.create(run("r1", "running"));
    const readerA = store.getVersioned("r1")!;
    const readerB = store.getVersioned("r1")!;

    const updated = store.update("r1", { status: "passed", completedAt: new Date().toISOString() }, readerA.revision);
    expect(updated.status).toBe("passed");
    expect(() => store.update("r1", { status: "failed" }, readerB.revision)).toThrow(OptimisticConcurrencyError);
    expect(store.getVersioned("r1")?.revision).toBe(1);
  });

  it("accepts sequential updates with their returned revision", () => {
    const store = new InMemoryRunStore();
    store.create(run("r2", "running"));

    const updatedA = store.update("r2", { status: "passed" }, store.getVersioned("r2")!.revision);
    expect(updatedA.status).toBe("passed");

    const current = store.getVersioned("r2")!;
    const updatedB = store.update("r2", { status: "failed" }, current.revision);
    expect(updatedB.status).toBe("failed");
    expect(store.getVersioned("r2")?.revision).toBe(2);
  });

  it("throws when updating a run that does not exist", () => {
    const store = new InMemoryRunStore();
    expect(() => store.update("missing", { status: "passed" }, 0)).toThrow("does not exist");
  });
});

function run(id: string, status: RunReport["status"], completedAt?: string): RunReport {
  return {
    id,
    scenarioId: "xlm-payment",
    scenarioVersion: 1,
    scenarioSchemaVersion: 1,
    scenarioContentHash: `sha256:${"a".repeat(64)}`,
    network: "testnet",
    status,
    createdAt: "2026-08-09T00:00:00.000Z",
    ...(completedAt && { completedAt }),
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
  };
}
