import { describe, expect, it, vi } from "vitest";
import { RunService } from "../src/run-service.js";
import { InMemoryRunStore } from "../src/run-store.js";
import type { LedgerExecution, LedgerGateway, ValidatedScenario } from "../src/domain.js";

const scenario: ValidatedScenario = {
  schemaVersion: 1,
  id: "xlm-payment",
  version: 1,
  name: "Test payment",
  description: "A bounded test scenario.",
  network: "testnet",
  accounts: [],
  assets: [],
  steps: [],
  assertions: [],
  contentHash: `sha256:${"a".repeat(64)}`,
};

describe("RunService monotonic duration", () => {
  it.each([
    { direction: "forward", wallClockJumpMs: 100_000 },
    { direction: "backward", wallClockJumpMs: -100_000 },
  ])("measures elapsed time independently of a $direction wall-clock jump", async ({ wallClockJumpMs }) => {
    let wallClock = Date.now();
    const createdAt = wallClock;
    let monotonic = 10_000;
    let resolveExecution!: (execution: LedgerExecution) => void;
    const gateway: LedgerGateway = {
      execute: vi.fn(() => new Promise<LedgerExecution>((resolve) => {
        resolveExecution = resolve;
      })),
    };
    const store = new InMemoryRunStore(10, 60_000, () => wallClock);
    const service = new RunService(
      store,
      gateway,
      { maxConcurrentRuns: 1, runTimeoutMs: 10_000, stepTimeoutMs: 5_000 },
      () => wallClock,
      undefined,
      () => monotonic,
    );

    const run = await service.start(scenario);
    await vi.waitFor(() => expect(gateway.execute).toHaveBeenCalledOnce());

    wallClock += wallClockJumpMs;
    monotonic += 1_500;
    resolveExecution({ steps: [], assertions: [] });

    await vi.waitFor(() => expect(service.getMetrics().runDuration.count).toBe(1));
    const completed = await service.get(run.id);
    const metrics = service.getMetrics();

    expect(Date.parse(run.createdAt)).toBe(createdAt);
    expect(Date.parse(completed!.completedAt!)).toBe(createdAt + wallClockJumpMs);
    expect(metrics.runDuration.totalMilliseconds).toBe(1_500);
  });
});
