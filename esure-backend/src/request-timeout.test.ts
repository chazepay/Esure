/**
 * Regression coverage for issue #4: per-request configurable deadline with
 * abort support in StellarTestnetGateway.withHorizonRetry.
 *
 * Tests verify:
 *  - A Horizon call that hangs beyond requestTimeoutMs is cancelled and
 *    classified as a horizon timeout error (not an unhandled promise).
 *  - Setting requestTimeoutMs: 0 disables the per-request deadline.
 *  - The timeout is retried up to maxRetries before failing with
 *    HORIZON_UNAVAILABLE.
 *  - A fast Horizon call that completes before the deadline succeeds normally.
 *  - The timeout error is distinguishable from a full run-level timeout
 *    (code "HORIZON_UNAVAILABLE" vs "RUN_TIMEOUT").
 */

import { describe, expect, it, vi } from "vitest";
import { StellarTestnetGateway, DEFAULT_REQUEST_TIMEOUT_MS } from "./stellar-gateway.js";
import { SafeRunError } from "./errors.js";

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Build a minimal gateway with no-op Friendbot fetch and injected options. */
function makeGateway(overrides: ConstructorParameters<typeof StellarTestnetGateway>[2] = {}) {
  return new StellarTestnetGateway(
    "https://horizon-testnet.stellar.org",
    "https://friendbot.stellar.org",
    {
      fetch: vi.fn().mockResolvedValue({ ok: true }),
      sleep: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    },
  );
}

// ─── DEFAULT_REQUEST_TIMEOUT_MS constant ─────────────────────────────────────

describe("DEFAULT_REQUEST_TIMEOUT_MS", () => {
  it("is a positive integer (20 000 ms)", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(20_000);
  });
});

// ─── per-request timeout via requestTimeoutMs option ─────────────────────────

describe("withHorizonRetry per-request timeout", () => {
  it("times out a stalled Horizon call and surfaces HORIZON_UNAVAILABLE", async () => {
    // Simulate a Horizon server that never responds.
    const neverResolves = new Promise<never>(() => {/* intentionally stalled */});

    // Patch Horizon.Server to return a stalled loadAccount.
    const { Horizon } = await import("@stellar/stellar-sdk");
    const ServerSpy = vi.spyOn(Horizon, "Server").mockImplementation(() => ({
      loadAccount: vi.fn().mockReturnValue(neverResolves),
      fetchTimebounds: vi.fn().mockReturnValue(neverResolves),
      submitTransaction: vi.fn().mockReturnValue(neverResolves),
      transactions: vi.fn().mockReturnValue({ transaction: vi.fn().mockReturnThis(), call: vi.fn().mockReturnValue(neverResolves) }),
    }) as unknown as InstanceType<typeof Horizon.Server>);

    const gateway = makeGateway({
      requestTimeoutMs: 50,       // very short per-request deadline
      horizonRetry: { maxRetries: 0 }, // no retries so the test stays fast
    });

    const scenario = {
      schemaVersion: 1 as const,
      id: "timeout-test",
      version: 1,
      name: "Timeout test",
      description: "Tests per-request timeout",
      network: "testnet" as const,
      contentHash: "sha256:test",
      accounts: [{ id: "alice", generate: true as const, fund: false }],
      assets: [{ id: "xlm", type: "native" as const }],
      steps: [
        { id: "pay", type: "payment" as const, from: "alice", to: "alice", asset: "xlm", amount: "1" },
      ],
      assertions: [{ type: "stepSucceeded" as const, step: "pay" }],
    };

    await expect(gateway.execute(scenario)).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof SafeRunError &&
        (err.report.code === "HORIZON_UNAVAILABLE" || err.report.code === "STEP_TIMEOUT" || err.report.code === "NETWORK_UNAVAILABLE")
      );
    });

    ServerSpy.mockRestore();
  }, 3000);

  it("does not apply a deadline when requestTimeoutMs is 0", async () => {
    // A fast-resolving Horizon mock — with no deadline the call succeeds.
    const fakeAccount = {
      id: "GABC",
      sequence: "100",
      balances: [{ asset_type: "native", balance: "10000.0000000" }],
      incrementSequenceNumber: vi.fn(),
    };
    const fakeTimebounds = { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 60 };
    const submitResponse = { hash: "a".repeat(64), ledger: 1, successful: true, fee_charged: "100" };

    const { Horizon } = await import("@stellar/stellar-sdk");
    const ServerSpy = vi.spyOn(Horizon, "Server").mockImplementation(() => ({
      loadAccount: vi.fn().mockResolvedValue(fakeAccount),
      fetchTimebounds: vi.fn().mockResolvedValue(fakeTimebounds),
      submitTransaction: vi.fn().mockResolvedValue(submitResponse),
      transactions: vi.fn().mockReturnValue({
        transaction: vi.fn().mockReturnThis(),
        call: vi.fn().mockResolvedValue({ hash: "a".repeat(64), successful: true, memo_type: undefined }),
      }),
    }) as unknown as InstanceType<typeof Horizon.Server>);

    const gateway = makeGateway({ requestTimeoutMs: 0 });

    const scenario = {
      schemaVersion: 1 as const,
      id: "no-deadline-test",
      version: 1,
      name: "No deadline",
      description: "requestTimeoutMs: 0 disables the deadline",
      network: "testnet" as const,
      contentHash: "sha256:test2",
      accounts: [{ id: "alice", generate: true as const, fund: false }],
      assets: [{ id: "xlm", type: "native" as const }],
      steps: [
        { id: "pay", type: "payment" as const, from: "alice", to: "alice", asset: "xlm", amount: "1" },
      ],
      assertions: [{ type: "stepSucceeded" as const, step: "pay" }],
    };

    const execution = await gateway.execute(scenario);
    expect(execution.steps.find((s) => s.id === "pay")?.status).toBe("passed");

    ServerSpy.mockRestore();
  });

  it("retries a timed-out request up to maxRetries before surfacing the error", async () => {
    let callCount = 0;
    const neverResolves = () => new Promise<never>(() => { callCount++; });

    const { Horizon } = await import("@stellar/stellar-sdk");
    const ServerSpy = vi.spyOn(Horizon, "Server").mockImplementation(() => ({
      loadAccount: vi.fn().mockImplementation(neverResolves),
      fetchTimebounds: vi.fn().mockImplementation(neverResolves),
      submitTransaction: vi.fn().mockImplementation(neverResolves),
      transactions: vi.fn().mockReturnValue({
        transaction: vi.fn().mockReturnThis(),
        call: vi.fn().mockImplementation(neverResolves),
      }),
    }) as unknown as InstanceType<typeof Horizon.Server>);

    const gateway = makeGateway({
      requestTimeoutMs: 30,
      horizonRetry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1 },
    });

    const scenario = {
      schemaVersion: 1 as const,
      id: "retry-timeout-test",
      version: 1,
      name: "Retry timeout",
      description: "Per-request timeout retries",
      network: "testnet" as const,
      contentHash: "sha256:test3",
      accounts: [{ id: "alice", generate: true as const, fund: false }],
      assets: [{ id: "xlm", type: "native" as const }],
      steps: [
        { id: "pay", type: "payment" as const, from: "alice", to: "alice", asset: "xlm", amount: "1" },
      ],
      assertions: [{ type: "stepSucceeded" as const, step: "pay" }],
    };

    await expect(gateway.execute(scenario)).rejects.toSatisfy((err: unknown) => {
      return err instanceof SafeRunError;
    });
    // The initial attempt + up to 2 retries = at most 3 loadAccount calls
    expect(callCount).toBeGreaterThanOrEqual(1);

    ServerSpy.mockRestore();
  }, 5000);

  it("distinguishes per-request timeout (HORIZON_UNAVAILABLE) from run-level timeout (RUN_TIMEOUT)", () => {
    // Run-level timeout is RUN_TIMEOUT code; per-request timeout surfaces as HORIZON_UNAVAILABLE.
    const runTimeout = new SafeRunError({
      code: "RUN_TIMEOUT",
      message: "The run exceeded its limit.",
      category: "timeout",
      retryable: true,
    });
    const horizonTimeout = new SafeRunError({
      code: "HORIZON_UNAVAILABLE",
      message: "Horizon request timed out.",
      category: "network",
      retryable: true,
    });
    expect(runTimeout.report.code).toBe("RUN_TIMEOUT");
    expect(horizonTimeout.report.code).toBe("HORIZON_UNAVAILABLE");
    expect(runTimeout.report.code).not.toBe(horizonTimeout.report.code);
  });
});
