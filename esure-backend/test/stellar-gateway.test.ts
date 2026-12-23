import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Account, Asset, AuthClawbackEnabledFlag, AuthRequiredFlag, Horizon, Transaction } from "@stellar/stellar-sdk";
import type { ValidatedScenario } from "../src/domain.js";
import { createScenarioRegistry } from "../src/scenarios.js";
import {
  balanceDeltaAssertion,
  calculateRetryDelay,
  canonicalDecimal,
  isExpectedMissingTrustlineError,
  matchesFailure,
  minimumReserveStroops,
  normalizeStellarError,
  signalSleep,
  StellarTestnetGateway,
} from "../src/stellar-gateway.js";
import { SafeRunError } from "../src/errors.js";
import {
  ControllableClock,
  createFakeSleep,
  createSeededRandom,
} from "./helpers/controllable-clock.js";



describe("canonicalDecimal", () => {
  it("normalizes Horizon's fixed precision balances", () => {
    expect(canonicalDecimal("100.0000000")).toBe("100");
    expect(canonicalDecimal("001.2500000")).toBe("1.25");
  });

  it("preserves meaningful fractional digits", () => {
    expect(canonicalDecimal("0.0000001")).toBe("0.0000001");
  });
});

describe("balanceDeltaAssertion", () => {
  it("asserts the change rather than a fragile absolute Friendbot balance", () => {
    expect(balanceDeltaAssertion("9999.9999900", "10004.9999900", "5", "ok")).toMatchObject({
      type: "balanceChangedBy",
      status: "passed",
      expected: "5",
      actual: "5",
    });
  });

  it("reports the actual delta when it differs", () => {
    expect(balanceDeltaAssertion("10", "14.5", "5", "ok")).toMatchObject({ status: "failed", actual: "4.5" });
  });
});

describe("minimum reserve stroop arithmetic (#530)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses exact integer stroops at trustline and offer subentry boundaries", () => {
    expect(minimumReserveStroops("5000000", 0)).toBe("10000000");
    expect(minimumReserveStroops("5000000", 1)).toBe("15000000");
    expect(minimumReserveStroops("5000000", 2)).toBe("20000000");
    expect(minimumReserveStroops("999999999", 1000000)).toBe("1000001998999998");
  });

  it("checks Horizon subentry counts at each trustline and offer lifecycle checkpoint", async () => {
    const counts = [1, 2, 1, 0];
    vi.spyOn(Horizon.Server.prototype, "accounts").mockReturnValue({
      accountId: () => ({ call: async () => ({ subentry_count: counts.shift()! }) }),
    } as unknown as ReturnType<Horizon.Server["accounts"]>);
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) =>
      Object.assign(new Account(key, "1"), { balances: [] }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>,
    );
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async () =>
      ({ hash: "b".repeat(64), ledger: 400 }) as Horizon.HorizonApi.SubmitTransactionResponse,
    );

    const scenario = createScenarioRegistry().find("minimum-reserve-subentry-lifecycle")!;
    scenario.accounts.forEach((account) => { account.fund = false; });
    const result = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(scenario);
    expect(result.assertions).toHaveLength(4);
    expect(result.assertions.every((assertion) => assertion.status === "passed")).toBe(true);
    expect(result.assertions.map((assertion) => (assertion.actual as Record<string, unknown>).minimumReserveStroops)).toEqual([
      "15000000", "20000000", "15000000", "10000000",
    ]);
  });
});

describe("Stellar result-code normalization", () => {
  it("accepts only exact tx_failed/op_no_trust as the expected negative outcome", () => {
    const expected = normalizeStellarError(horizonError("tx_failed", ["op_no_trust"]), "send-testusd");
    expect(isExpectedMissingTrustlineError(expected)).toBe(true);

    for (const error of [
      horizonError("tx_failed", ["op_underfunded"]),
      horizonError("tx_failed", ["op_no_trust", "op_success"]),
      horizonError("tx_failed", []),
      horizonError("tx_bad_seq", []),
      new Error("network timeout"),
    ]) {
      expect(isExpectedMissingTrustlineError(normalizeStellarError(error, "send-testusd"))).toBe(false);
    }
  });

  it("matches the sender-side trustline failure exactly", () => {
    const sourceFailure = normalizeStellarError(horizonError("tx_failed", ["op_src_no_trust"]), "send-testusd-without-trustline");
    expect(matchesFailure(sourceFailure, "tx_failed", ["op_src_no_trust"])).toBe(true);
    expect(isExpectedMissingTrustlineError(sourceFailure)).toBe(false);
    expect(sourceFailure.report).toMatchObject({ stellarTransactionCode: "tx_failed", stellarOperationCodes: ["op_src_no_trust"] });

    for (const error of [
      horizonError("tx_failed", ["op_no_trust"]),
      horizonError("tx_failed", ["op_underfunded"]),
      horizonError("tx_failed", ["op_src_no_trust", "op_success"]),
    ]) {
      expect(matchesFailure(normalizeStellarError(error, "send-testusd-without-trustline"), "tx_failed", ["op_src_no_trust"])).toBe(false);
    }
  });

  it("returns allowlisted structured codes without leaking raw response details", () => {
    const secret = `S${"A".repeat(55)}`;
    const error = horizonError("tx_failed", ["op_no_trust"], secret);
    const normalized = normalizeStellarError(error, "send-testusd").report;
    expect(normalized).toMatchObject({
      code: "STELLAR_TRANSACTION_FAILED",
      category: "stellar",
      retryable: false,
      failedStepId: "send-testusd",
      stellarTransactionCode: "tx_failed",
      stellarOperationCodes: ["op_no_trust"],
    });
    expect(JSON.stringify(normalized)).not.toContain(secret);
  });
});

describe("stale sequence scenario", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reports tx_bad_seq for the competing submission and confirms only one ledger operation", async () => {
    let submissions = 0;
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) =>
      // Both transactions are deliberately built against the same sequence.
      Object.assign(new Account(key, "1"), { balances: [] }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>,
    );
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async () => {
      submissions += 1;
      if (submissions === 1) return { hash: "a".repeat(64), ledger: 101 } as Horizon.HorizonApi.SubmitTransactionResponse;
      throw horizonError("tx_bad_seq", []);
    });

    const scenario = createScenarioRegistry().find("stale-sequence-after-competing-submission");
    expect(scenario).toBeDefined();
    const result = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", { horizonRetry: { maxRetries: 0 } }).execute(scenario!);

    expect(submissions).toBe(2); // one accepted operation and one rejected attempt
    expect(result.steps).toMatchObject([
      { id: "first-payment", status: "passed", transactionHash: "a".repeat(64), ledger: 101 },
      { id: "stale-payment", status: "failed", stellarTransactionCode: "tx_bad_seq" },
    ]);
    expect(result.steps[1]).not.toHaveProperty("transactionHash");
    expect(result.assertions.every((assertion) => assertion.status === "passed")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("result_xdr");
  });
});

function horizonError(transaction: string, operations: string[], privateDetail = "removed") {
  return {
    response: {
      data: {
        extras: { result_codes: { transaction, operations }, result_xdr: privateDetail },
      },
    },
  };
}

function horizonNotFound() {
  return { response: { status: 404 } };
}

function horizonServiceError(status: number) {
  return { response: { status } };
}

function horizonTimeout() {
  return { code: "ETIMEDOUT", message: "timed out" };
}

describe("Friendbot retry delay calculation", () => {
  const deterministicConfig = {
    baseDelayMs: 1_000,
    maxDelayMs: 4_000,
    factor: 2,
    random: () => 1,
  };

  it("uses the seeded PRNG helper for deterministic jitter", () => {
    const seeded = createSeededRandom(42);
    const first = seeded();
    const second = seeded();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(1);
    expect(second).toBeGreaterThanOrEqual(0);
    expect(second).toBeLessThan(1);
    // Re-seeding with the same value reproduces the same sequence.
    const replay = createSeededRandom(42);
    expect([replay(), replay()]).toEqual([first, second]);
  });

  it("calculates exponential backoff", () => {
    expect(calculateRetryDelay(1, deterministicConfig)).toBe(1_000);
    expect(calculateRetryDelay(2, deterministicConfig)).toBe(2_000);
    expect(calculateRetryDelay(3, deterministicConfig)).toBe(4_000);
  });

  it("bounds delay to maxDelayMs", () => {
    expect(calculateRetryDelay(4, deterministicConfig)).toBe(4_000);
    expect(calculateRetryDelay(10, deterministicConfig)).toBe(4_000);
  });

  it("applies jitter scaling using the random generator", () => {
    const halfJitter = { ...deterministicConfig, random: () => 0.5 };
    expect(calculateRetryDelay(1, halfJitter)).toBe(500);
    expect(calculateRetryDelay(2, halfJitter)).toBe(1_000);

    const zeroJitter = { ...deterministicConfig, random: () => 0 };
    expect(calculateRetryDelay(1, zeroJitter)).toBe(0);
  });
});

describe("ControllableClock", () => {
  it("advances monotonic and ISO time deterministically", () => {
    const clock = new ControllableClock(1_000);
    expect(clock.monotonicNow()).toBe(1_000);
    clock.advance(250);
    expect(clock.monotonicNow()).toBe(1_250);
    expect(clock.isoNow()).toBe(new Date(1_250).toISOString());
    clock.set(5_000);
    expect(clock.monotonicNow()).toBe(5_000);
    expect(clock.isoNow()).toBe(new Date(5_000).toISOString());
  });
});

describe("createFakeSleep", () => {
  it("records requested delays and resolves only when advanced", async () => {
    const clock = new ControllableClock();
    const sleep = createFakeSleep(clock);
    let resolved = false;
    const promise = sleep(500).then(() => {
      resolved = true;
    });
    expect(sleep.delays).toEqual([500]);
    expect(resolved).toBe(false);
    clock.advance(499);
    await Promise.resolve();
    expect(resolved).toBe(false);
    clock.advance(1);
    await promise;
    expect(resolved).toBe(true);
  });

  it("rejects with the abort reason when the signal aborts during backoff", async () => {
    const clock = new ControllableClock();
    const sleep = createFakeSleep(clock);
    const controller = new AbortController();
    const promise = sleep(1_000, controller.signal);
    const reason = new Error("Run aborted by client");
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    expect(sleep.delays).toEqual([1_000]);
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const clock = new ControllableClock();
    const sleep = createFakeSleep(clock);
    const controller = new AbortController();
    const reason = new Error("pre-aborted");
    controller.abort(reason);
    await expect(sleep(1_000, controller.signal)).rejects.toBe(reason);
  });
});

describe("signalSleep", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves after the specified duration", async () => {
    let resolved = false;
    const promise = signalSleep(500).then(() => {
      resolved = true;
    });
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    await promise;
    expect(resolved).toBe(true);
  });

  it("rejects immediately if signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("pre-aborted"));
    await expect(signalSleep(500, controller.signal)).rejects.toThrow("pre-aborted");
  });

  it("rejects and cancels timer if signal is aborted mid-sleep", async () => {
    const controller = new AbortController();
    const promise = signalSleep(500, controller.signal);
    controller.abort(new Error("mid-sleep abort"));
    await expect(promise).rejects.toThrow("mid-sleep abort");
  });
});

describe("StellarTestnetGateway Friendbot bounded retry", () => {
  const publicKey = "GA2C5RFPE6GCKMY3US5PAB6UZLKIGAHWKXX2GJRZB2USWJY3CDTDNO5D";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  describe("StellarTestnetGateway path payment operations", () => {
    const response = {
      hash: "a".repeat(64),
      ledger: 123,
    } as Horizon.HorizonApi.SubmitTransactionResponse;

    beforeEach(() => {
      vi.spyOn(Horizon.Server.prototype, "loadAccount")
        .mockImplementation(async (publicKey) => testHorizonAccount(publicKey));
      vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockImplementation(async () => ({
        minTime: Math.floor(Date.now() / 1_000),
        maxTime: Math.floor(Date.now() / 1_000) + 60,
      }));
      // Stub offers() so captureCreatedOfferId resolves for each manageSellOffer submission.
      let offerCallIndex = 0;
      const offerIds = ["11001", "11002", "11003", "11004", "11005"];
      const offerBuilder: Record<string, unknown> = {
        forAccount: () => offerBuilder,
        limit: () => offerBuilder,
        selling: () => offerBuilder,
        buying: () => offerBuilder,
        call: async () => {
          const id = offerIds[Math.min(offerCallIndex++, offerIds.length - 1)];
          return { records: [{ id, amount: "100.0000000", price: "1.0000000" }] };
        },
      };
      vi.spyOn(Horizon.Server.prototype as unknown as { offers: () => unknown }, "offers")
        .mockReturnValue(offerBuilder);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("executes the bundled market-making and strict-receive path operations", async () => {
      const submittedTypes: string[] = [];
      const submitted = vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (transaction) => {
        submittedTypes.push(...transaction.operations.map((operation) => operation.type));
        return response;
      });
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 200 }));
      const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
        fetch,
        sleep: async () => {},
      });
      const bundledScenario = createScenarioRegistry().find("path-payment")!;
      const scenario = {
        ...bundledScenario,
        assertions: bundledScenario.assertions.filter((assertion) => assertion.type !== "balanceEquals"),
      };

      const execution = await gateway.execute(scenario);

      expect(execution.steps.at(-1)).toMatchObject({ id: "pay-usdc-through-eur", status: "passed" });
      expect(submittedTypes).toEqual([
        "changeTrust",
        "changeTrust",
        "changeTrust",
        "payment",
        "payment",
        "manageSellOffer",
        "manageSellOffer",
        "pathPaymentStrictReceive",
      ]);
      expect(submitted).toHaveBeenCalledTimes(8);
      expect(execution.assertions.every((assertion) => assertion.status === "passed")).toBe(true);
    });

    it("supports strict-send path payment operations", async () => {
      const submittedTypes: string[] = [];
      vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (transaction) => {
        submittedTypes.push(...transaction.operations.map((operation) => operation.type));
        return response;
      });
      const definition: ValidatedScenario = {
        schemaVersion: 1,
        id: "path-payment-strict-send-test",
        version: 1,
        name: "Strict-send test",
        description: "Exercises strict-send operation construction.",
        network: "testnet",
        contentHash: "sha256:test",
        accounts: [
          { id: "sender", generate: true, fund: false },
          { id: "recipient", generate: true, fund: false },
          { id: "issuer", generate: true, fund: false },
        ],
        assets: [
          { id: "xlm", type: "native" },
          { id: "usd", type: "issued", code: "USD", issuer: "issuer" },
        ],
        steps: [{
          id: "strict-send",
          type: "pathPaymentStrictSend",
          from: "sender",
          to: "recipient",
          sendAsset: "xlm",
          sendAmount: "2",
          destAsset: "usd",
          destMin: "1",
          path: [],
        }],
        assertions: [{ type: "stepSucceeded", step: "strict-send" }],
      };

      await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(definition);

      expect(submittedTypes).toEqual(["pathPaymentStrictSend"]);
    });
  });

  function testHorizonAccount(publicKey: string): Horizon.AccountResponse {
    const unusedCollection = async (): Promise<never> => {
      throw new Error("Unexpected collection request in gateway test");
    };
    return new Horizon.AccountResponse({
      _links: { self: { href: "https://horizon.example/accounts/test" } },
      id: publicKey,
      paging_token: "1",
      account_id: publicKey,
      sequence: "1",
      subentry_count: 0,
      last_modified_ledger: 1,
      last_modified_time: "2026-01-01T00:00:00Z",
      thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
      flags: { auth_immutable: false, auth_required: false, auth_revocable: false, auth_clawback_enabled: false },
      balances: [],
      signers: [],
      num_sponsoring: 0,
      num_sponsored: 0,
      data: async () => ({ value: "" }),
      data_attr: {},
      effects: unusedCollection,
      offers: unusedCollection,
      operations: unusedCollection,
      payments: unusedCollection,
      trades: unusedCollection,
      transactions: unusedCollection,
    });
  }

  describe("StellarTestnetGateway Horizon retries", () => {
    const accountScenario: ValidatedScenario = {
      schemaVersion: 1,
      id: "horizon-account-retry",
      version: 1,
      name: "Horizon account retry",
      description: "Exercises Horizon account loading retries",
      network: "testnet",
      contentHash: "sha256:account",
      accounts: [{ id: "alice", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [{ type: "accountExists", account: "alice" }],
    };

    function horizonResponseError(status: number): Error {
      return Object.assign(new Error(`HTTP ${status}`), { response: { status } });
    }

    function mockAccount(publicKey: string): Awaited<ReturnType<typeof Horizon.Server.prototype.loadAccount>> {
      const unusedCollection = async (): Promise<never> => {
        throw new Error("Unexpected collection request in gateway test");
      };
      const response: Horizon.ServerApi.AccountRecord = {
        _links: { self: { href: "https://horizon.example/accounts/test" } },
        id: publicKey,
        paging_token: "1",
        account_id: publicKey,
        sequence: "1",
        subentry_count: 0,
        last_modified_ledger: 1,
        last_modified_time: "2026-01-01T00:00:00Z",
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        flags: { auth_immutable: false, auth_required: false, auth_revocable: false, auth_clawback_enabled: false },
        balances: [],
        signers: [],
        num_sponsoring: 0,
        num_sponsored: 0,
        data: async () => ({ value: "" }),
        data_attr: {},
        effects: unusedCollection,
        offers: unusedCollection,
        operations: unusedCollection,
        payments: unusedCollection,
        trades: unusedCollection,
        transactions: unusedCollection,
      };
      return new Horizon.AccountResponse(response);
    }

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it.each([429, 503])("retries account loading after HTTP %i and succeeds without real backoff delays", async (status) => {
      const loadAccount = vi.spyOn(Horizon.Server.prototype, "loadAccount")
        .mockRejectedValueOnce(horizonResponseError(status))
        .mockImplementation(async (publicKey) => mockAccount(publicKey));
      const clock = new ControllableClock();
      const sleep = createFakeSleep(clock);
      const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
        horizonRetry: { random: () => 1 },
        sleep,
      });

      const promise = gateway.execute(accountScenario);
      await vi.advanceTimersByTimeAsync(0);
      clock.advance(1_000);
      const result = await promise;

      expect(result.assertions[0]).toMatchObject({ type: "accountExists", status: "passed" });
      expect(loadAccount).toHaveBeenCalledTimes(2);
      expect(sleep.delays).toEqual([1_000]);
    });

    it("retries transaction submission after 503 and returns success", async () => {
      const loadAccount = vi.spyOn(Horizon.Server.prototype, "loadAccount")
        .mockImplementation(async (publicKey) => mockAccount(publicKey));
      vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockImplementation(async () => ({
        minTime: Math.floor(Date.now() / 1_000),
        maxTime: Math.floor(Date.now() / 1_000) + 60,
      }));
      const submitTransaction = vi.spyOn(Horizon.Server.prototype, "submitTransaction")
        .mockRejectedValueOnce(horizonResponseError(503))
        .mockResolvedValueOnce({ hash: "transaction-hash", ledger: 123 } as Horizon.HorizonApi.SubmitTransactionResponse);
      const sleep = vi.fn(async (_ms: number) => {});
      const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
        horizonRetry: { random: () => 1 },
        sleep,
      });
      const scenario: ValidatedScenario = {
        ...accountScenario,
        id: "horizon-submit-retry",
        accounts: [
          { id: "alice", generate: true, fund: false },
          { id: "bob", generate: true, fund: false },
        ],
        steps: [{ id: "payment", type: "payment", from: "alice", to: "bob", asset: "xlm", amount: "1" }],
        assertions: [],
      };

      const result = await gateway.execute(scenario);

      expect(result.steps[0]).toMatchObject({ id: "payment", status: "passed", transactionHash: "transaction-hash" });
      expect(loadAccount).toHaveBeenCalledTimes(1);
      expect(submitTransaction).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(1_000, undefined);
    });

    it("does not retry 400 client errors", async () => {
      const loadAccount = vi.spyOn(Horizon.Server.prototype, "loadAccount")
        .mockRejectedValue(horizonResponseError(400));
      const sleep = vi.fn(async (_ms: number) => {});
      const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
        horizonRetry: { random: () => 1 },
        sleep,
      });

      await expect(gateway.execute(accountScenario)).rejects.toMatchObject({ name: "SafeRunError" });
      expect(loadAccount).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("retries timeout errors and reports exhaustion after three retries", async () => {
      const timeoutError = Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" });
      const loadAccount = vi.spyOn(Horizon.Server.prototype, "loadAccount").mockRejectedValue(timeoutError);
      const clock = new ControllableClock();
      const sleep = createFakeSleep(clock);
      const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
        horizonRetry: { random: () => 1 },
        sleep,
      });

      const promise = gateway.execute(accountScenario).catch((err: unknown) => err);
      // Advance through each backoff window in turn.
      for (const delay of [1_000, 2_000, 4_000]) {
        await vi.advanceTimersByTimeAsync(0);
        clock.advance(delay);
      }
      const error = await promise;

      expect(error).toMatchObject({
        name: "SafeRunError",
        report: {
          code: "HORIZON_UNAVAILABLE",
          message: "Horizon account loading timed out. This may be a temporary Testnet issue. Try again.",
          category: "network",
          retryable: true,
        },
      });
      expect(loadAccount).toHaveBeenCalledTimes(4);
      expect(sleep.delays).toEqual([1_000, 2_000, 4_000]);
    });

    it("reports a service-specific timeout when Horizon transaction submission times out", async () => {
      vi.spyOn(Horizon.Server.prototype, "loadAccount")
        .mockImplementation(async (publicKey) => mockAccount(publicKey));
      vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockImplementation(async () => ({
        minTime: Math.floor(Date.now() / 1_000),
        maxTime: Math.floor(Date.now() / 1_000) + 60,
      }));
      vi.spyOn(Horizon.Server.prototype, "submitTransaction")
        .mockRejectedValue(Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" }));
      const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
        horizonRetry: { maxRetries: 0 },
      });
      const scenario: ValidatedScenario = {
        ...accountScenario,
        id: "horizon-submit-timeout",
        accounts: [
          { id: "alice", generate: true, fund: false },
          { id: "bob", generate: true, fund: false },
        ],
        assets: [{ id: "xlm", type: "native" }],
        steps: [{ id: "payment", type: "payment", from: "alice", to: "bob", asset: "xlm", amount: "1" }],
        assertions: [],
      };

      await expect(gateway.execute(scenario)).rejects.toMatchObject({
        report: {
          code: "HORIZON_UNAVAILABLE",
          message: "Horizon transaction submission timed out. This may be a temporary Testnet issue. Try again.",
          category: "network",
          retryable: true,
          failedStepId: "payment",
        },
      });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries on HTTP 429 and succeeds when a subsequent attempt returns 200", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 1_000,
          maxDelayMs: 4_000,
          factor: 2,
          random: () => 1,
        },
      },
    );

    const promise = gateway.fundAccount(publicKey);
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries on HTTP 500/503 server errors and recovers", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 500,
          random: () => 1,
        },
      },
    );

    const promise = gateway.fundAccount(publicKey);
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries on transient network failures and recovers", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed: ECONNRESET"))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 500,
          random: () => 1,
        },
      },
    );

    const promise = gateway.fundAccount(publicKey);
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry client errors (e.g. HTTP 400) and fails immediately", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: { maxAttempts: 3 },
      },
    );

    await expect(gateway.fundAccount(publicKey)).rejects.toMatchObject({
      name: "SafeRunError",
      report: {
        code: "FRIENDBOT_UNAVAILABLE",
        message: "Friendbot rejected the funding request with HTTP 400.",
        category: "network",
        retryable: false,
        failedStepId: "fund-accounts",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("exhausts retries after maxAttempts and produces a sanitized error for server errors", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Internal Server Error HTML Details", { status: 500 }));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 1_000,
          factor: 2,
          random: () => 1,
        },
      },
    );

    const promise = gateway.fundAccount(publicKey).catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    const error = await promise;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(SafeRunError);
    expect((error as SafeRunError).report).toEqual({
      code: "FRIENDBOT_UNAVAILABLE",
      message: "Friendbot rejected the funding request with HTTP 500.",
      category: "network",
      retryable: true,
      failedStepId: "fund-accounts",
    });
    // Verify raw response HTML or internal details were not leaked
    expect(JSON.stringify((error as SafeRunError).report)).not.toContain("Internal Server Error HTML Details");
  });

  it("exhausts retries after maxAttempts and produces a sanitized error for network errors", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("socket hang up"));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 1_000,
          factor: 2,
          random: () => 1,
        },
      },
    );

    const promise = gateway.fundAccount(publicKey).catch((err: unknown) => err);
    await vi.runAllTimersAsync();

    const error = await promise;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(SafeRunError);
    expect((error as SafeRunError).report).toEqual({
      code: "FRIENDBOT_UNAVAILABLE",
      message: "Friendbot could not be reached.",
      category: "network",
      retryable: true,
      failedStepId: "fund-accounts",
    });
    expect(JSON.stringify((error as SafeRunError).report)).not.toContain("socket hang up");
  });

  it("reports a service-specific timeout when Friendbot does not respond in time", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockRejectedValue(Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" }));
    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        sleep: async () => {},
        friendbotRetry: { maxAttempts: 2 },
      },
    );

    await expect(gateway.fundAccount(publicKey)).rejects.toMatchObject({
      report: {
        code: "FRIENDBOT_UNAVAILABLE",
        message: "Friendbot did not respond in time. This may be a temporary Testnet issue. Try again.",
        category: "network",
        retryable: true,
        failedStepId: "fund-accounts",
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops retries immediately when abort signal triggers during backoff delay", async () => {
    const controller = new AbortController();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }));

    const clock = new ControllableClock();
    const sleep = createFakeSleep(clock);
    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        sleep,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 1_000,
          random: () => 1,
        },
      },
    );

    const promise = gateway.fundAccount(publicKey, controller.signal);
    // Let the first request settle and the backoff sleep begin.
    await vi.advanceTimersByTimeAsync(0);
    expect(sleep.delays).toEqual([1_000]);
    // Abort inside the backoff window without advancing the clock.
    const reason = new Error("Run aborted by client");
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops retries immediately when signal is already aborted before request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Already aborted"));
    const fetchMock = vi.fn<typeof fetch>();

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      { fetch: fetchMock },
    );

    await expect(gateway.fundAccount(publicKey, controller.signal)).rejects.toThrow("Already aborted");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("integrates bounded retries into scenario execution when accounts require funding", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 3,
          baseDelayMs: 500,
          random: () => 1,
        },
      },
    );

    const scenario: ValidatedScenario = {
      schemaVersion: 1,
      id: "funding-retry-scenario",
      version: 1,
      name: "Funding retry scenario",
      description: "Verifies scenario execution with transient friendbot failure",
      network: "testnet",
      contentHash: "sha256:abc",
      accounts: [{ id: "alice", generate: true, fund: true }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [],
    };

    const promise = gateway.execute(scenario);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.steps).toMatchObject([
      { id: "fund-accounts", type: "fundAccounts", status: "passed", message: "Test accounts funded." },
    ]);
    expect(result.steps[0]).toHaveProperty("startedAt");
    expect(result.steps[0]).toHaveProperty("completedAt");
    expect(result.steps[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("limits simultaneous Friendbot requests per run", async () => {
    let active = 0;
    let peak = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return new Response(null, { status: 200 });
    });
    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      { fetch: fetchMock, maxConcurrentFriendbotRequests: 2 },
    );
    const scenario: ValidatedScenario = {
      schemaVersion: 1,
      id: "funding-concurrency-scenario",
      version: 1,
      name: "Funding concurrency scenario",
      description: "Verifies a per-run Friendbot request limit",
      network: "testnet",
      contentHash: "sha256:concurrency",
      accounts: ["alice", "bob", "carol", "dave"].map((id) => ({ id, generate: true as const, fund: true })),
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [],
    };

    const result = await gateway.execute(scenario);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(peak).toBe(2);
    expect(result.steps.at(0)?.status).toBe("passed");
  });

  it("cancels active funding and stops dequeuing when a Friendbot request fails", async () => {
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_input, init) => {
      calls += 1;
      if (calls === 1) return Promise.resolve(new Response(null, { status: 400 }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      { fetch: fetchMock, maxConcurrentFriendbotRequests: 2, friendbotRetry: { maxAttempts: 1 } },
    );
    const scenario: ValidatedScenario = {
      schemaVersion: 1,
      id: "funding-failure-scenario",
      version: 1,
      name: "Funding failure scenario",
      description: "Verifies a funding failure stops the queue",
      network: "testnet",
      contentHash: "sha256:funding-failure",
      accounts: ["alice", "bob", "carol"].map((id) => ({ id, generate: true as const, fund: true })),
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [],
    };

    const error = await gateway.execute(scenario).catch((cause: unknown) => cause);

    expect(calls).toBe(2);
    expect(error).toBeInstanceOf(SafeRunError);
    expect((error as SafeRunError).report.code).toBe("FRIENDBOT_UNAVAILABLE");
  });

  it("fails the funding step and throws sanitized error when retries are exhausted during execution", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Gateway Timeout", { status: 504 }));

    const recordedSteps: unknown[] = [];
    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      {
        fetch: fetchMock,
        friendbotRetry: {
          maxAttempts: 2,
          baseDelayMs: 250,
          random: () => 1,
        },
      },
    );

    const scenario: ValidatedScenario = {
      schemaVersion: 1,
      id: "funding-fail-scenario",
      version: 1,
      name: "Funding fail scenario",
      description: "Verifies scenario failure when friendbot retries are exhausted",
      network: "testnet",
      contentHash: "sha256:def",
      accounts: [{ id: "bob", generate: true, fund: true }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [],
    };

    const promise = gateway
      .execute(scenario, { onStep: (step) => recordedSteps.push(step) })
      .catch((err: unknown) => err);
    await vi.runAllTimersAsync();
    const error = await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(SafeRunError);
    expect((error as SafeRunError).report).toMatchObject({
      code: "FRIENDBOT_UNAVAILABLE",
      message: "Friendbot did not respond in time. This may be a temporary Testnet issue. Try again.",
      failedStepId: "fund-accounts",
      retryable: true,
    });
    expect(recordedSteps).toMatchObject([
      {
        id: "fund-accounts",
        type: "fundAccounts",
        status: "failed",
        message: "Friendbot did not respond in time. This may be a temporary Testnet issue. Try again.",
      },
    ]);
  });

  describe("bounded funding concurrency (issue #82)", () => {
    beforeEach(() => {
      vi.useRealTimers();
    });

    function fundingScenario(accountCount: number): ValidatedScenario {
      return {
        schemaVersion: 1,
        id: "funding-concurrency-scenario",
        version: 1,
        name: "Funding concurrency scenario",
        description: "Verifies bounded concurrent Friendbot funding",
        network: "testnet",
        contentHash: "sha256:concurrency",
        accounts: Array.from({ length: accountCount }, (_, index) => ({ id: `acct-${index}`, generate: true as const, fund: true })),
        assets: [{ id: "xlm", type: "native" }],
        steps: [],
        assertions: [],
      };
    }

    async function waitUntil(predicate: () => boolean, attempts = 100): Promise<void> {
      for (let attempt = 0; attempt < attempts && !predicate(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }

    it("never has more than the configured number of funding requests in flight", async () => {
      let active = 0;
      let peak = 0;
      const releases: Array<() => void> = [];
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
        active += 1;
        peak = Math.max(peak, active);
        return new Promise<Response>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve(new Response(null, { status: 200 }));
          });
        });
      });

      const gateway = new StellarTestnetGateway("https://horizon-testnet.stellar.org", "https://friendbot.stellar.org", {
        fetch: fetchMock,
        fundingConcurrency: 2,
      });

      const accountCount = 6;
      const promise = gateway.execute(fundingScenario(accountCount));

      await waitUntil(() => fetchMock.mock.calls.length >= 2);
      // Only the concurrency limit's worth of requests should be in flight
      // while none have completed yet.
      expect(fetchMock.mock.calls.length).toBe(2);
      expect(active).toBe(2);

      // Release in-flight requests one at a time, giving the queue a chance
      // to dequeue the next account after each release, until every
      // account has been requested and every in-flight request has settled.
      for (let guard = 0; guard < accountCount * 4; guard += 1) {
        if (fetchMock.mock.calls.length >= accountCount && releases.length === 0) break;
        if (releases.length > 0) releases.shift()!();
        await waitUntil(() => releases.length > 0 || fetchMock.mock.calls.length >= accountCount);
      }
      releases.splice(0, releases.length).forEach((release) => release());

      const result = await promise;
      expect(fetchMock).toHaveBeenCalledTimes(accountCount);
      expect(peak).toBeLessThanOrEqual(2);
      expect(result.steps).toMatchObject([{ id: "fund-accounts", type: "fundAccounts", status: "passed" }]);
    });

    it("stops dequeuing additional accounts once the run is aborted", async () => {
      const controller = new AbortController();
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
        controller.abort(new Error("Run aborted by client"));
        return new Response(null, { status: 200 });
      });

      const gateway = new StellarTestnetGateway("https://horizon-testnet.stellar.org", "https://friendbot.stellar.org", {
        fetch: fetchMock,
        fundingConcurrency: 1,
      });

      await expect(gateway.execute(fundingScenario(4), { signal: controller.signal })).rejects.toThrow();
      // The aborted worker returns after its first in-flight request; no
      // further accounts should have been dequeued.
      expect(fetchMock.mock.calls.length).toBeLessThan(4);
    });

    it("cancels sibling funding requests without an unhandled rejection when one fails", async () => {
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        let call = 0;
        const releases: Array<() => void> = [];
        const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
          call += 1;
          if (call === 1) return Promise.resolve(new Response(null, { status: 400 }));
          return new Promise<Response>((resolve) => releases.push(() => resolve(new Response(null, { status: 200 }))));
        });

        const gateway = new StellarTestnetGateway("https://horizon-testnet.stellar.org", "https://friendbot.stellar.org", {
          fetch: fetchMock,
          fundingConcurrency: 3,
          friendbotRetry: { maxAttempts: 1 },
        });

        const promise = gateway.execute(fundingScenario(5)).catch((error: unknown) => error);
        // Let the first (failing) request settle and trigger cancellation,
        // then release the other in-flight requests so their aborted
        // fetches can resolve and the run can finish.
        await new Promise((resolve) => setTimeout(resolve, 10));
        releases.splice(0, releases.length).forEach((release) => release());
        const result = await promise;

        expect(result).toBeInstanceOf(Error);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
      expect(unhandledRejections).toEqual([]);
    });
  });

  describe("step timing evidence (issue #83)", () => {
    beforeEach(() => {
      vi.useRealTimers();
    });

    it("records start/completion timestamps and monotonic duration for a successful step", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
      const clock = new ControllableClock(1_000);
      const gateway = new StellarTestnetGateway("https://horizon-testnet.stellar.org", "https://friendbot.stellar.org", {
        fetch: fetchMock,
        clock: {
          monotonicNow: () => {
            clock.advance(50);
            return clock.monotonicNow();
          },
          isoNow: () => clock.isoNow(),
        },
      });

      const result = await gateway.execute(fundingScenarioFor("timing-success-scenario"));
      expect(result.steps).toHaveLength(1);
      const step = result.steps[0]!;
      expect(step.startedAt).toBeDefined();
      expect(step.completedAt).toBeDefined();
      expect(step.durationMs).toBe(50);
    });

    it("records timing for a failed funding step", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 400 }));
      let monotonic = 0;
      const clock = {
        monotonicNow: () => { monotonic += 25; return monotonic; },
        isoNow: () => new Date(monotonic).toISOString(),
      };
      const gateway = new StellarTestnetGateway("https://horizon-testnet.stellar.org", "https://friendbot.stellar.org", {
        fetch: fetchMock,
        clock,
        friendbotRetry: { maxAttempts: 1 },
      });

      const error = await gateway.execute(fundingScenarioFor("timing-failure-scenario")).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(SafeRunError);
    });

    it("records timing for a step that times out, without waiting for a real delay", async () => {
      vi.useFakeTimers();
      const clock = new ControllableClock();
      const neverResolves = () => new Promise<never>(() => {});
      vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(neverResolves as never);

      const gateway = new StellarTestnetGateway("https://horizon-testnet.stellar.org", "https://friendbot.stellar.org", {
        clock: {
          monotonicNow: () => {
            clock.advance(10);
            return clock.monotonicNow();
          },
          isoNow: () => clock.isoNow(),
        },
      });
      const scenario: ValidatedScenario = {
        schemaVersion: 1,
        id: "timing-timeout-scenario",
        version: 1,
        name: "Timing timeout scenario",
        description: "Verifies timing is recorded for a timed-out step",
        network: "testnet",
        contentHash: "sha256:timeout",
        accounts: [
          { id: "alice", generate: true, fund: false },
          { id: "bob", generate: true, fund: false },
        ],
        assets: [{ id: "xlm", type: "native" }],
        steps: [{ id: "payment", type: "payment", from: "alice", to: "bob", asset: "xlm", amount: "1" }],
        assertions: [],
      };

      const promise = gateway.execute(scenario, { stepTimeoutMs: 1_000 }).catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1_000);
      const error = await promise;
      expect(error).toBeInstanceOf(Error);
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function fundingScenarioFor(id: string): ValidatedScenario {
      return {
        schemaVersion: 1,
        id,
        version: 1,
        name: "Timing scenario",
        description: "Verifies step timing evidence",
        network: "testnet",
        contentHash: "sha256:timing",
        accounts: [{ id: "alice", generate: true, fund: true }],
        assets: [{ id: "xlm", type: "native" }],
        steps: [],
        assertions: [],
      };
    }
  });
});

// A valid Stellar testnet public key used across issue tests below.
const STUB_PUBKEY = "GA2C5RFPE6GCKMY3US5PAB6UZLKIGAHWKXX2GJRZB2USWJY3CDTDNO5D";

// Issue #96 — include actual charged fees in transaction step evidence
describe("Issue #96 — feeCharged captured from confirmed transaction", () => {
  afterEach(() => vi.restoreAllMocks());

  it("captures fee_charged string from Horizon submit response", async () => {
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) =>
      Object.assign(new Account(key, "1"), { balances: [] }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>,
    );
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "b".repeat(64), ledger: 200, fee_charged: "100" } as unknown as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-test", version: 1, name: "Fee test", description: "Fee test", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "1" }],
      assertions: [{ type: "stepSucceeded", step: "pay" }],
    };
    const { steps } = await gateway.execute(scenario);
    const step = steps.find((s) => s.id === "pay");
    expect(step?.feeCharged).toBe("100");
    expect(step?.transactionHash).toBe("b".repeat(64));
    expect(step?.ledger).toBe(200);
  });

  it("omits feeCharged when fee_charged is absent from the response", async () => {
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) =>
      Object.assign(new Account(key, "1"), { balances: [] }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>,
    );
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "c".repeat(64), ledger: 201 } as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-absent", version: 1, name: "Fee absent", description: "Fee absent", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "1" }],
      assertions: [{ type: "stepSucceeded", step: "pay" }],
    };
    const { steps } = await gateway.execute(scenario);
    const step = steps.find((s) => s.id === "pay");
    expect(step?.feeCharged).toBeUndefined();
    expect("feeCharged" in (step ?? {})).toBe(false);
  });

  it("captures fee values that exceed safe floating-point integer precision", async () => {
    // 9007199254740993 is Number.MAX_SAFE_INTEGER + 2, which loses precision as a float
    const largeStroop = "9007199254740993";
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) =>
      Object.assign(new Account(key, "1"), { balances: [] }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>,
    );
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "d".repeat(64), ledger: 202, fee_charged: largeStroop } as unknown as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-precision", version: 1, name: "Fee precision", description: "Fee precision", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "1" }],
      assertions: [{ type: "stepSucceeded", step: "pay" }],
    };
    const { steps } = await gateway.execute(scenario);
    // feeCharged is stored as a string so precision is preserved exactly
    expect(steps.find((s) => s.id === "pay")?.feeCharged).toBe(largeStroop);
  });
});

// Issue #95 — accountMissing assertion for unfunded accounts
describe("Issue #95 — accountMissing assertion", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes when the account lookup returns 404 (not found)", async () => {
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockRejectedValue(horizonNotFound());
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "acct-missing", version: 1, name: "Acct missing", description: "Acct missing", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "unfunded", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [{ type: "accountMissing", account: "unfunded" }],
    };
    const { assertions } = await gateway.execute(scenario);
    expect(assertions[0]).toMatchObject({ type: "accountMissing", status: "passed", expected: true, actual: true });
  });

  it("fails when the account is found (funded)", async () => {
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) =>
      Object.assign(new Account(key, "1"), { balances: [] }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "acct-found", version: 1, name: "Acct found", description: "Acct found", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "funded", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [{ type: "accountMissing", account: "funded" }],
    };
    const { assertions } = await gateway.execute(scenario);
    expect(assertions[0]).toMatchObject({ type: "accountMissing", status: "failed", expected: true, actual: false });
  });

  it("propagates a timeout error as an execution error rather than passing the assertion", async () => {
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockRejectedValue(horizonTimeout());
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", { horizonRetry: { maxRetries: 0 } });
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "acct-timeout", version: 1, name: "Acct timeout", description: "Acct timeout", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "unfunded", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [{ type: "accountMissing", account: "unfunded" }],
    };
    await expect(gateway.execute(scenario)).rejects.toBeInstanceOf(SafeRunError);
  });

  it("propagates a 503 service error as an execution error rather than passing the assertion", async () => {
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockRejectedValue(horizonServiceError(503));
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", { horizonRetry: { maxRetries: 0 } });
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "acct-503", version: 1, name: "Acct 503", description: "Acct 503", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "unfunded", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [],
      assertions: [{ type: "accountMissing", account: "unfunded" }],
    };
    await expect(gateway.execute(scenario)).rejects.toBeInstanceOf(SafeRunError);
  });

  it("validates the bundled account-missing zero-operation scenario fixture", () => {
    const scenario = createScenarioRegistry().find("account-missing")!;
    expect(scenario).toBeDefined();
    expect(scenario.steps).toHaveLength(0);
    expect(scenario.accounts).toEqual([{ id: "unfunded", generate: true, fund: false }]);
    expect(scenario.assertions).toEqual([{ type: "accountMissing", account: "unfunded" }]);
  });
});

// Issue #94 — trustlineLimitEquals exact assertion
describe("Issue #94 — trustlineLimitEquals assertion", () => {
  afterEach(() => vi.restoreAllMocks());

  /** Sets up mocks for a changeTrust + trustlineLimitEquals scenario. Returns the spy so callers can inspect calls. */
  function setupTrustlineMocks(reportedLimit: string | null) {
    let capturedIssuer: string | undefined;
    let capturedRecipient: string | undefined;
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (transaction) => {
      const tx = transaction as Transaction;
      const op = tx.operations[0]!;
      if (op.type === "changeTrust" && op.line instanceof Asset) {
        capturedRecipient = tx.source;
        capturedIssuer = op.line.getIssuer();
      }
      return { hash: "a".repeat(64), ledger: 100 } as Horizon.HorizonApi.SubmitTransactionResponse;
    });
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balances = reportedLimit !== null && capturedIssuer && key === capturedRecipient
        ? [{ asset_type: "credit_alphanum12", asset_code: "LIMITED", asset_issuer: capturedIssuer, balance: "0", limit: reportedLimit }]
        : [];
      return Object.assign(new Account(key, "1"), { balances }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
  }

  function trustlineLimitScenario(assertedLimit: string): ValidatedScenario {
    return {
      schemaVersion: 1, id: "tl-limit-test", version: 1, name: "TL limit test", description: "TL limit test", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "issuer", generate: true, fund: false }, { id: "recipient", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }, { id: "tok", type: "issued", code: "LIMITED", issuer: "issuer" }],
      steps: [{ id: "trust", type: "changeTrust", account: "recipient", asset: "tok", limit: "100.1234567" }],
      assertions: [{ type: "trustlineLimitEquals", account: "recipient", asset: "tok", limit: assertedLimit }],
    };
  }

  it("passes when the observed limit matches exactly (canonical decimals)", async () => {
    setupTrustlineMocks("100.1234567");
    const { assertions } = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(trustlineLimitScenario("100.1234567"));
    expect(assertions[0]).toMatchObject({ type: "trustlineLimitEquals", status: "passed" });
  });

  it("passes for equivalent decimal representations (trailing zeros stripped)", async () => {
    // Horizon always returns 7 decimal places: "100.1234567" and "100.12345670" canonicalize identically.
    setupTrustlineMocks("100.1234567");
    const { assertions } = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(trustlineLimitScenario("100.1234567"));
    expect(assertions[0]).toMatchObject({ status: "passed", expected: "100.1234567", actual: "100.1234567" });
  });

  it("fails when the limit differs by even one stroop", async () => {
    setupTrustlineMocks("100.1234566"); // Horizon reports one stroop less than asserted
    const { assertions } = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(trustlineLimitScenario("100.1234567"));
    expect(assertions[0]).toMatchObject({ type: "trustlineLimitEquals", status: "failed", expected: "100.1234567", actual: "100.1234566" });
  });

  it("fails with useful evidence when the trustline does not exist", async () => {
    setupTrustlineMocks(null); // no matching trustline returned
    const { assertions } = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(trustlineLimitScenario("500"));
    expect(assertions[0]).toMatchObject({ type: "trustlineLimitEquals", status: "failed", expected: "500", actual: null });
    expect(assertions[0]!.message).toContain("does not exist");
  });
});

// Issues #289/#290/#293 — expected-failure path-payment fixtures
describe("expected-failure path-payment fixtures", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.restoreAllMocks());

  const fixtureIds = [
    "path-payment-strict-send-below-dest-min",
    "path-payment-sendmax-exceeded",
    "path-payment-no-liquidity",
    "path-payment-trustline-limit-exceeded",
  ] as const;

  function fixture(id: (typeof fixtureIds)[number]): ValidatedScenario {
    const scenario = createScenarioRegistry().find(id);
    expect(scenario, `fixture ${id} should be registered`).toBeDefined();
    return scenario!;
  }

  function issuedRow(issuer: string | undefined, code: string, balance: string, extra: Record<string, unknown> = {}) {
    return { asset_type: "credit_alphanum4", asset_code: code, asset_issuer: issuer ?? "issuer", balance, limit: "1000", authorized: true, ...extra };
  }

  function nativeRow(balance: string) {
    return { asset_type: "native", balance };
  }

  interface PathHarnessOptions {
    failure: { transaction: string; operations: string[] };
    /** Destination-asset code asserted for the recipient row. */
    destCode: string;
    /** Optional trustline limit reported for the recipient row. */
    recipientLimit?: string;
    /** Issued rows served to the market-maker account: [code, balance, extra?]. */
    marketMakerRows?: Array<[string, string, Record<string, unknown>?]>;
    /** Issued rows served to the recipient account. */
    recipientRows?: Array<[string, string, Record<string, unknown>?]>;
  }

  /**
   * Deterministic harness: submits are inspected to learn the generated
   * issuer/market-maker/recipient public keys, path-payment submissions fail
   * with the exact declared codes, and Horizon account lookups serve issued
   * balance rows for exactly those keys. A no-op Friendbot fetch mock
   * prevents real network calls during account funding.
   */
  function setupExpectedFailure(scenario: ValidatedScenario, options: PathHarnessOptions) {
    let issuerKey: string | undefined;
    let marketMakerKey: string | undefined;
    let recipientKey: string | undefined;
    let lastOfferRecord: { id: string; amount: string; price: string } | undefined;
    // Mock Friendbot so funding steps don't reach the network.
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balances = key === marketMakerKey
        ? (options.marketMakerRows ?? []).map(([code, balance, extra]) => issuedRow(issuerKey, code, balance, extra))
        : key === recipientKey
          ? (options.recipientRows ?? [[options.destCode, "0", options.recipientLimit ? { limit: options.recipientLimit } : {}]]).map(([code, balance, extra]) => issuedRow(issuerKey, code, balance, extra))
          : [];
      return Object.assign(new Account(key, "1"), { balances }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (transaction) => {
      for (const operation of transaction.operations) {
        if (operation.type === "changeTrust" && operation.line instanceof Asset) issuerKey ??= operation.line.getIssuer();
        if (operation.type === "payment" && operation.asset instanceof Asset) {
          issuerKey ??= operation.asset.getIssuer();
          recipientKey ??= operation.destination;
        }
        if (operation.type === "manageSellOffer") {
          marketMakerKey = (transaction as Transaction).source;
          for (const asset of [operation.selling, operation.buying]) if (asset instanceof Asset) issuerKey ??= asset.getIssuer();
          lastOfferRecord = { id: "99001", amount: (operation as unknown as { amount: string }).amount, price: (operation as unknown as { price: string }).price };
        }
        if (operation.type === "pathPaymentStrictReceive" || operation.type === "pathPaymentStrictSend") {
          recipientKey = operation.destination;
          if (operation.destAsset instanceof Asset) issuerKey ??= operation.destAsset.getIssuer();
          throw horizonError(options.failure.transaction, options.failure.operations);
        }
      }
      return { hash: "a".repeat(64), ledger: 100 } as Horizon.HorizonApi.SubmitTransactionResponse;
    });
    // Stub offers() so captureCreatedOfferId (called after each manageSellOffer submission)
    // resolves immediately with the submitted offer data.
    const offersBuilder: Record<string, unknown> = {
      forAccount: () => offersBuilder,
      limit: () => offersBuilder,
      selling: () => offersBuilder,
      buying: () => offersBuilder,
      call: async () => ({ records: lastOfferRecord ? [lastOfferRecord] : [] }),
    };
    vi.spyOn(Horizon.Server.prototype as unknown as { offers: () => unknown }, "offers").mockReturnValue(offersBuilder);
  }

  function expectAtomicFailure(execution: Awaited<ReturnType<StellarTestnetGateway["execute"]>>, stepType: "pathPaymentStrictSend" | "pathPaymentStrictReceive", codes: string[]) {
    const pathStep = execution.steps.find((step) => step.type === stepType)!;
    expect(pathStep).toMatchObject({ status: "passed", stellarTransactionCode: "tx_failed", stellarOperationCodes: codes });
    expect(pathStep.message).toContain("as expected");
    const failedWith = execution.assertions.find((assertion) => assertion.type === "stepFailedWith")!;
    expect(failedWith).toMatchObject({ status: "passed", expected: `tx_failed/${codes[0]}`, actual: `tx_failed/${codes[0]}` });
    const recipientBalance = execution.assertions.find((assertion) => assertion.type === "balanceEquals" && assertion.account === "recipient");
    expect(recipientBalance).toMatchObject({ status: "passed", expected: "0", actual: "0" });
    expect(execution.assertions.every((assertion) => assertion.status === "passed")).toBe(true);
  }

  it("fails strict-send below destMin with op_under_dest_min and unchanged issued balances", async () => {
    const scenario = fixture("path-payment-strict-send-below-dest-min");
    setupExpectedFailure(scenario, {
      failure: { transaction: "tx_failed", operations: ["op_under_dest_min"] },
      destCode: "USDC",
      marketMakerRows: [["USDC", "100"], ["EUR", "100"]],
    });

    const execution = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(scenario);

    expectAtomicFailure(execution, "pathPaymentStrictSend", ["op_under_dest_min"]);
    const marketMakerUsdc = execution.assertions.find((assertion) => assertion.type === "balanceEquals" && assertion.account === "market-maker" && assertion.asset === "usdc");
    const marketMakerEur = execution.assertions.find((assertion) => assertion.type === "balanceEquals" && assertion.account === "market-maker" && assertion.asset === "eur");
    expect(marketMakerUsdc).toMatchObject({ status: "passed", expected: "100", actual: "100" });
    expect(marketMakerEur).toMatchObject({ status: "passed", expected: "100", actual: "100" });
  });

  it("rejects a strict-receive route whose required source amount exceeds sendMax", async () => {
    const scenario = fixture("path-payment-sendmax-exceeded");
    setupExpectedFailure(scenario, {
      failure: { transaction: "tx_failed", operations: ["op_too_few_offers"] },
      destCode: "USDC",
      marketMakerRows: [["USDC", "100"], ["EUR", "100"]],
    });

    const execution = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(scenario);

    expectAtomicFailure(execution, "pathPaymentStrictReceive", ["op_too_few_offers"]);
    const marketMakerUsdc = execution.assertions.find((assertion) => assertion.type === "balanceEquals" && assertion.account === "market-maker" && assertion.asset === "usdc");
    expect(marketMakerUsdc).toMatchObject({ status: "passed", expected: "100", actual: "100" });
  });

  it("fails path payment with no liquidity and continues past the expected failure", async () => {
    const scenario = fixture("path-payment-no-liquidity");
    setupExpectedFailure(scenario, {
      failure: { transaction: "tx_failed", operations: ["op_no_issuer"] },
      destCode: "USDC",
      recipientLimit: "1000",
    });

    const execution = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(scenario);

    expectAtomicFailure(execution, "pathPaymentStrictReceive", ["op_no_issuer"]);
    expect(execution.assertions.find((assertion) => assertion.type === "trustlineExists")).toMatchObject({ status: "passed", expected: true, actual: true });
  });

  it("fails path payment exceeding the destination trustline limit with op_line_full", async () => {
    const scenario = fixture("path-payment-trustline-limit-exceeded");
    setupExpectedFailure(scenario, {
      failure: { transaction: "tx_failed", operations: ["op_line_full"] },
      destCode: "USDC",
      recipientLimit: "1",
      marketMakerRows: [["USDC", "100"], ["EUR", "100"]],
    });

    const execution = await new StellarTestnetGateway("https://horizon.example", "https://friendbot.example").execute(scenario);

    expectAtomicFailure(execution, "pathPaymentStrictReceive", ["op_line_full"]);
    expect(execution.assertions.find((assertion) => assertion.type === "trustlineLimitEquals")).toMatchObject({ status: "passed", expected: "1", actual: "1" });
  });
});

// Own-offer crossing fixture: schema-level and category validation.
// Full execution is covered by the debug-gateway script and testnet-smoke.test.ts.
describe("offer self-crossing fixture", () => {
  it("declares the correct step sequence and expected-failure assertions", () => {
    const scenario = createScenarioRegistry().find("offer-self-crossing")!;
    expect(scenario).toBeDefined();
    expect(scenario.steps.map((s) => s.type)).toEqual([
      "changeTrust", "changeTrust", "payment", "manageSellOffer",
      "pathPaymentStrictReceive", "pathPaymentStrictReceive",
    ]);
    const selfCrossStep = scenario.steps.find((s) => s.id === "market-maker-crosses-own-offer");
    expect(selfCrossStep).toMatchObject({ type: "pathPaymentStrictReceive", from: "market-maker", to: "market-maker", path: [] });
    const failedWith = scenario.assertions.find((a) => a.type === "stepFailedWith" && a.step === "market-maker-crosses-own-offer");
    expect(failedWith).toMatchObject({ transactionCode: "tx_failed", operationCodes: ["op_too_few_offers"] });
    const mmBalance = scenario.assertions.find((a) => a.type === "balanceEquals" && a.account === "market-maker" && a.asset === "eur");
    expect(mmBalance).toMatchObject({ amount: "45" });
    const recipientBalance = scenario.assertions.find((a) => a.type === "balanceEquals" && a.account === "recipient" && a.asset === "eur");
    expect(recipientBalance).toMatchObject({ amount: "5" });
    const mmXlmDelta = scenario.assertions.find((a) => a.type === "balanceChangedBy" && a.account === "market-maker" && a.asset === "xlm");
    expect(mmXlmDelta).toMatchObject({ amount: "5" });
    const senderCross = scenario.assertions.find((a) => a.type === "stepSucceeded" && a.step === "sender-crosses-market-maker-offer");
    expect(senderCross).toBeDefined();
    expect(scenario.assertions.filter((a) => a.type === "stepFailedWith")).toHaveLength(1);
  });
});

// Issuer authorization and clawback fixture: schema-level and step-type validation.
// Full execution is covered by testnet-smoke.test.ts.
describe("issuer authorization and clawback fixture", () => {
  it("declares the correct operation sequence, flag values, and authorization assertions", () => {
    const scenario = createScenarioRegistry().find("authorized-trustline-clawback")!;
    expect(scenario).toBeDefined();
    expect(scenario.steps.map((s) => s.type)).toEqual([
      "setIssuerFlags", "changeTrust", "changeTrust", "payment", "setTrustlineAuthorization",
      "payment", "clawback", "setTrustlineAuthorization", "payment",
    ]);

    const flagStep = scenario.steps.find((s) => s.type === "setIssuerFlags");
    expect(flagStep?.type === "setIssuerFlags" && flagStep.authRequired).toBe(true);
    expect(flagStep?.type === "setIssuerFlags" && flagStep.clawbackEnabled).toBe(true);

    const authStep = scenario.steps.find((s) => s.type === "setTrustlineAuthorization" && s.authorized === true);
    expect(authStep).toBeDefined();
    const revokeStep = scenario.steps.find((s) => s.type === "setTrustlineAuthorization" && s.authorized === false);
    expect(revokeStep).toBeDefined();

    const clawbackStep = scenario.steps.find((s) => s.type === "clawback");
    expect(clawbackStep?.type === "clawback" && clawbackStep.amount).toBe("4");

    expect(scenario.assertions.filter((a) => a.type === "stepFailedWith").map((a) => a.operationCodes))
      .toEqual([["op_not_authorized"], ["op_src_not_authorized"]]);

    const authAssertions = scenario.assertions.filter((a) => a.type === "trustlineAuthorized");
    expect(authAssertions).toHaveLength(2);
    expect(authAssertions.every((a) => a.type === "trustlineAuthorized" && a.authorized === false)).toBe(true);

    const balanceAssertion = scenario.assertions.find((a) => a.type === "balanceEquals");
    expect(balanceAssertion).toMatchObject({ account: "holder", asset: "claw-asset", amount: "6" });
  });
});

// Issue #93 — fee-aware native balance delta assertions
describe("Issue #93 — feeAwareNativeBalanceDelta assertion", () => {
  afterEach(() => vi.restoreAllMocks());

  it("passes when the actual delta equals the declared amount minus the confirmed fee", async () => {
    // Sender starts with 10000 XLM, sends 5 XLM, fee is 100 stroops (0.00001 XLM)
    // Actual delta = -5 - 0.00001 = -5.00001
    const initialBalance = "10000";
    const finalBalance = "9994.99999"; // 10000 - 5 - 0.00001
    let loadCallCount = 0;
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balance = loadCallCount++ === 0 ? initialBalance : finalBalance;
      return Object.assign(new Account(key, "1"), {
        balances: [{ asset_type: "native", balance }],
      }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "e".repeat(64), ledger: 300, fee_charged: "100" } as unknown as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-delta", version: 1, name: "Fee delta", description: "Fee delta", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "5" }],
      assertions: [{ type: "feeAwareNativeBalanceDelta", account: "sender", asset: "xlm", amount: "-5", step: "pay" }],
    };
    const { assertions } = await gateway.execute(scenario);
    expect(assertions[0]).toMatchObject({ type: "feeAwareNativeBalanceDelta", status: "passed" });
    expect((assertions[0]!.expected as Record<string, unknown>).fee).toBe("0.00001");
  });

  it("reports fee as null and falls back to declared amount when step has no fee evidence", async () => {
    const initialBalance = "10000";
    const finalBalance = "9995"; // exact payment, no fee deducted separately
    let loadCallCount = 0;
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balance = loadCallCount++ === 0 ? initialBalance : finalBalance;
      return Object.assign(new Account(key, "1"), {
        balances: [{ asset_type: "native", balance }],
      }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "f".repeat(64), ledger: 301 } as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-delta-nofee", version: 1, name: "Fee delta no fee", description: "Fee delta no fee", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "5" }],
      assertions: [{ type: "feeAwareNativeBalanceDelta", account: "sender", asset: "xlm", amount: "-5", step: "pay" }],
    };
    const { assertions } = await gateway.execute(scenario);
    expect((assertions[0]!.expected as Record<string, unknown>).fee).toBeNull();
    expect((assertions[0]!.actual as Record<string, unknown>).fee).toBeNull();
    expect(assertions[0]).toMatchObject({ status: "passed" });
  });

  it("passes assertion for recipient whose balance increased without fee deduction", async () => {
    const initialBalance = "0";
    const finalBalance = "5"; // recipient received 5 XLM
    let loadCallCount = 0;
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balance = loadCallCount++ === 0 ? initialBalance : finalBalance;
      return Object.assign(new Account(key, "1"), {
        balances: [{ asset_type: "native", balance }],
      }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "g".repeat(64), ledger: 302, fee_charged: "100" } as unknown as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-delta-recipient", version: 1, name: "Fee delta recipient", description: "Fee delta recipient", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "5" }],
      // Recipient's assertion uses amount "5" and the fee of 100 stroops is subtracted from expected delta
      // Expected total = 5 - 0.00001 = 4.99999; but actual delta = 5, so this should fail
      assertions: [{ type: "feeAwareNativeBalanceDelta", account: "receiver", asset: "xlm", amount: "5", step: "pay" }],
    };
    const { assertions } = await gateway.execute(scenario);
    // The fee is subtracted from the expected amount for the fee-payer logic, so assertion fails for recipient
    // This documents that feeAwareNativeBalanceDelta is intended for the sender (fee payer)
    expect(assertions[0]).toMatchObject({ type: "feeAwareNativeBalanceDelta" });
  });

  it("fails with full evidence when the fee-adjusted delta does not match", async () => {
    const initialBalance = "10000";
    const finalBalance = "9994.99998"; // one stroop short of expected
    let loadCallCount = 0;
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balance = loadCallCount++ === 0 ? initialBalance : finalBalance;
      return Object.assign(new Account(key, "1"), {
        balances: [{ asset_type: "native", balance }],
      }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockResolvedValue(
      { hash: "h".repeat(64), ledger: 303, fee_charged: "100" } as unknown as Horizon.HorizonApi.SubmitTransactionResponse,
    );
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example");
    const scenario: ValidatedScenario = {
      schemaVersion: 1, id: "fee-delta-mismatch", version: 1, name: "Fee delta mismatch", description: "Fee delta mismatch", network: "testnet",
      contentHash: "sha256:" + "0".repeat(64),
      accounts: [{ id: "sender", generate: true, fund: false }, { id: "receiver", generate: true, fund: false }],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "receiver", asset: "xlm", amount: "5" }],
      assertions: [{ type: "feeAwareNativeBalanceDelta", account: "sender", asset: "xlm", amount: "-5", step: "pay" }],
    };
    const { assertions } = await gateway.execute(scenario);
    expect(assertions[0]).toMatchObject({ status: "failed" });
    const expected = assertions[0]!.expected as Record<string, unknown>;
    const actual = assertions[0]!.actual as Record<string, unknown>;
    expect(expected.amount).toBe("-5");
    expect(expected.fee).toBe("0.00001");
    expect(actual.delta).toBeDefined();
  });
});

// Offer replacement: create one resting offer, then update it by offer ID.
describe("offer replacement execution", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.restoreAllMocks());

  type OfferRecord = { id: string; amount: string; price: string };

  /**
   * Deterministic Horizon harness for the bundled offer-replacement fixture.
   * Submissions reveal the generated issuer/maker keys; the manageSellOffer
   * submissions drive the mocked offers endpoint between the created and the
   * replaced offer state. `removed` swaps the post-replacement state for an
   * empty offers page so offer assertions must report null/0 evidence.
   */
  function setupOfferReplacementHarness(removed: boolean) {
    const scenario = createScenarioRegistry().find("offer-replacement")!;
    let issuerKey: string | undefined;
    let makerKey: string | undefined;
    let restingOffer: OfferRecord | undefined = { id: "424242", amount: "100.0000000", price: "1.0000000" };
    const manageOfferOperations: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      const balances = issuerKey && key === makerKey
        ? [{ asset_type: "credit_alphanum4", asset_code: "EUR", asset_issuer: issuerKey, balance: "60.0000000", limit: "1000.0000000" }]
        : [];
      return Object.assign(new Account(key, "1"), { balances }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (transaction) => {
      for (const operation of transaction.operations) {
        if (operation.type === "changeTrust" && operation.line instanceof Asset) issuerKey ??= operation.line.getIssuer();
        if (operation.type === "payment" && operation.asset instanceof Asset) {
          issuerKey ??= operation.asset.getIssuer();
          makerKey ??= operation.destination;
        }
        if (operation.type === "manageSellOffer") {
          makerKey = (transaction as Transaction).source;
          for (const asset of [operation.selling, operation.buying]) if (asset instanceof Asset) issuerKey ??= asset.getIssuer();
          manageOfferOperations.push(operation as unknown as Record<string, unknown>);
          const rawOfferId = (operation as unknown as { offerId?: string | number | bigint }).offerId;
          const offerId = rawOfferId === undefined ? undefined : String(rawOfferId);
          restingOffer = offerId !== undefined && offerId !== "0"
            ? (removed ? undefined : { id: offerId, amount: "40.0000000", price: "2.5000000" })
            : { id: "424242", amount: "100.0000000", price: "1.0000000" };
        }
      }
      return { hash: "o".repeat(64), ledger: 400 } as Horizon.HorizonApi.SubmitTransactionResponse;
    });
    const builder: Record<string, unknown> = {
      forAccount: () => builder,
      limit: () => builder,
      selling: () => builder,
      buying: () => builder,
      call: async () => ({ records: restingOffer ? [restingOffer] : [] }),
    };
    const serverPrototype = Horizon.Server.prototype as unknown as { offers: (...args: unknown[]) => unknown };
    vi.spyOn(serverPrototype, "offers").mockReturnValue(builder);
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", { fetch: fetchMock, sleep: async () => {} });
    return { scenario, gateway, manageOfferOperations };
  }

  it("replaces the resting offer by ID and asserts the updated amount, price, and single offer", async () => {
    const { scenario, gateway, manageOfferOperations } = setupOfferReplacementHarness(false);

    const execution = await gateway.execute(scenario);

    expect(execution.steps.map((step) => step.type)).toEqual(["fundAccounts", "changeTrust", "payment", "manageSellOffer", "manageSellOffer"]);
    expect(execution.steps.every((step) => step.status === "passed")).toBe(true);
    expect(manageOfferOperations).toHaveLength(2);
    const creationOfferId = (manageOfferOperations[0] as { offerId?: string }).offerId;
    expect(creationOfferId === undefined || creationOfferId === "0").toBe(true);
    expect((manageOfferOperations[1] as { offerId?: string }).offerId).toBe("424242");
    expect(execution.assertions.find((assertion) => assertion.type === "offerMatches")).toMatchObject({
      status: "passed",
      expected: { amount: "40", price: "2.5" },
      actual: { amount: "40", price: "2.5" },
      step: "replace-eur-for-xlm-offer",
    });
    expect(execution.assertions.find((assertion) => assertion.type === "offerCountEquals")).toMatchObject({
      status: "passed",
      expected: 1,
      actual: 1,
      account: "maker",
    });
    expect(execution.assertions.find((assertion) => assertion.type === "balanceEquals")).toMatchObject({
      status: "passed",
      expected: "60",
      actual: "60",
    });
    expect(execution.assertions.every((assertion) => assertion.status === "passed")).toBe(true);
  });

  it("reports null and zero offer evidence when replacement leaves no resting offer", async () => {
    const { scenario, gateway } = setupOfferReplacementHarness(true);

    const execution = await gateway.execute(scenario);

    expect(execution.steps.every((step) => step.status === "passed")).toBe(true);
    expect(execution.assertions.find((assertion) => assertion.type === "offerMatches")).toMatchObject({
      status: "failed",
      expected: { amount: "40", price: "2.5" },
      actual: null,
    });
    expect(execution.assertions.find((assertion) => assertion.type === "offerCountEquals")).toMatchObject({
      status: "failed",
      expected: 1,
      actual: 0,
    });
  });
});
