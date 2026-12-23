/**
 * Regression coverage for issue #2: beginSponsoring / endSponsoring operations.
 *
 * Tests verify:
 *  - Schema accepts well-formed sponsorship step pairs.
 *  - Schema rejects: missing beginStep reference, mismatched sponsored account,
 *    self-sponsorship, unknown accounts.
 *  - Gateway executes the paired transaction (submitSponsorship) and records
 *    the begin step as a transaction step + end step as a synthetic pass.
 *  - endSponsoring steps that arrive out-of-order (no prior begin) are rejected
 *    at validation time, not at execution time.
 */

import { describe, expect, it, vi } from "vitest";
import { validateScenarioDefinition, ScenarioValidationError } from "./scenario-schema.js";
import { prepareScenario } from "./scenario-loader.js";

// ─── minimal valid sponsorship scenario definition ───────────────────────────

const base = {
  schemaVersion: 1 as const,
  id: "sponsor-test",
  version: 1,
  name: "Sponsor test",
  description: "Tests sponsorship pair validation",
  network: "testnet" as const,
  accounts: [
    { id: "sponsor", generate: true as const, fund: true },
    { id: "sponsored", generate: true as const, fund: true },
  ],
  assets: [{ id: "xlm", type: "native" as const }],
};

function makeScenario(overrides: Partial<typeof base & { steps: unknown[]; assertions: unknown[] }>) {
  return {
    ...base,
    steps: [
      { id: "begin", type: "beginSponsoring", sponsor: "sponsor", sponsored: "sponsored" },
      { id: "end", type: "endSponsoring", sponsored: "sponsored", beginStep: "begin" },
    ],
    assertions: [
      { type: "stepSucceeded", step: "begin" },
      { type: "stepSucceeded", step: "end" },
    ],
    ...overrides,
  };
}

// ─── schema validation ────────────────────────────────────────────────────────

describe("sponsorship schema validation", () => {
  it("accepts a valid beginSponsoring / endSponsoring pair", () => {
    const scenario = makeScenario({});
    expect(() => validateScenarioDefinition(scenario)).not.toThrow();
  });

  it("rejects endSponsoring that references an unknown beginStep", () => {
    const scenario = makeScenario({
      steps: [
        { id: "begin", type: "beginSponsoring", sponsor: "sponsor", sponsored: "sponsored" },
        { id: "end", type: "endSponsoring", sponsored: "sponsored", beginStep: "nonexistent" },
      ],
    });
    expect(() => validateScenarioDefinition(scenario)).toThrow(ScenarioValidationError);
    try {
      validateScenarioDefinition(scenario);
    } catch (err) {
      expect(err instanceof ScenarioValidationError && err.issues.some((i) => i.includes("nonexistent"))).toBe(true);
    }
  });

  it("rejects endSponsoring where sponsored account does not match beginStep", () => {
    const scenario = {
      ...base,
      accounts: [
        { id: "sponsor", generate: true as const, fund: true },
        { id: "sponsored", generate: true as const, fund: true },
        { id: "other", generate: true as const, fund: true },
      ],
      assets: [{ id: "xlm", type: "native" as const }],
      steps: [
        { id: "begin", type: "beginSponsoring", sponsor: "sponsor", sponsored: "sponsored" },
        { id: "end", type: "endSponsoring", sponsored: "other", beginStep: "begin" },
      ],
      assertions: [
        { type: "stepSucceeded", step: "begin" },
        { type: "stepSucceeded", step: "end" },
      ],
    };
    expect(() => validateScenarioDefinition(scenario)).toThrow(ScenarioValidationError);
    try {
      validateScenarioDefinition(scenario);
    } catch (err) {
      expect(err instanceof ScenarioValidationError && err.issues.some((i) => i.includes("sponsored account"))).toBe(true);
    }
  });

  it("rejects self-sponsorship (sponsor === sponsored)", () => {
    const scenario = makeScenario({
      steps: [
        { id: "begin", type: "beginSponsoring", sponsor: "sponsor", sponsored: "sponsor" },
        { id: "end", type: "endSponsoring", sponsored: "sponsor", beginStep: "begin" },
      ],
    });
    expect(() => validateScenarioDefinition(scenario)).toThrow(ScenarioValidationError);
    try {
      validateScenarioDefinition(scenario);
    } catch (err) {
      expect(err instanceof ScenarioValidationError && err.issues.some((i) => i.includes("different"))).toBe(true);
    }
  });

  it("rejects beginSponsoring that references unknown accounts", () => {
    const scenario = makeScenario({
      steps: [
        { id: "begin", type: "beginSponsoring", sponsor: "unknown-a", sponsored: "unknown-b" },
        { id: "end", type: "endSponsoring", sponsored: "unknown-b", beginStep: "begin" },
      ],
    });
    expect(() => validateScenarioDefinition(scenario)).toThrow(ScenarioValidationError);
  });

  it("rejects endSponsoring pointing to a non-beginSponsoring step", () => {
    const scenario = {
      ...base,
      assets: [{ id: "xlm", type: "native" as const }],
      steps: [
        { id: "pay", type: "payment", from: "sponsor", to: "sponsored", asset: "xlm", amount: "1" },
        { id: "end", type: "endSponsoring", sponsored: "sponsored", beginStep: "pay" },
      ],
      assertions: [
        { type: "stepSucceeded", step: "pay" },
      ],
    };
    expect(() => validateScenarioDefinition(scenario)).toThrow(ScenarioValidationError);
    try {
      validateScenarioDefinition(scenario);
    } catch (err) {
      expect(err instanceof ScenarioValidationError && err.issues.some((i) => i.includes("beginSponsoring"))).toBe(true);
    }
  });
});

// ─── category derivation ──────────────────────────────────────────────────────

describe("deriveCategories includes sponsorship", () => {
  it("tags a scenario containing beginSponsoring as 'sponsorship'", async () => {
    const { deriveCategories } = await import("./scenario-loader.js");
    const definition = {
      steps: [
        { id: "begin", type: "beginSponsoring" as const, sponsor: "sponsor", sponsored: "sponsored" },
        { id: "end", type: "endSponsoring" as const, sponsored: "sponsored", beginStep: "begin" },
      ],
      assertions: [],
    };
    expect(deriveCategories(definition)).toContain("sponsorship");
  });

  it("does not tag a payment-only scenario as 'sponsorship'", async () => {
    const { deriveCategories } = await import("./scenario-loader.js");
    const definition = {
      steps: [
        { id: "pay", type: "payment" as const, from: "a", to: "b", asset: "xlm", amount: "1" },
      ],
      assertions: [],
    };
    expect(deriveCategories(definition)).not.toContain("sponsorship");
  });
});

// ─── gateway execution (mocked Horizon) ──────────────────────────────────────

describe("StellarTestnetGateway sponsorship execution", () => {
  it("executes beginSponsoring as a transaction and endSponsoring as a synthetic pass", async () => {
    const { StellarTestnetGateway } = await import("./stellar-gateway.js");
    const { Keypair } = await import("@stellar/stellar-sdk");

    const sponsorKp = Keypair.random();
    const sponsoredKp = Keypair.random();
    const issuerKp = Keypair.random();

    // Mock Horizon.Server entirely so no network calls are made
    const fakeHash = "a".repeat(64);
    const fakeAccount = (publicKey: string) => ({
      id: publicKey,
      sequence: "100",
      balances: [{ asset_type: "native", balance: "10000.0000000" }],
      incrementSequenceNumber: vi.fn(),
    });
    const fakeTimebounds = { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 60 };
    const submitResponse = {
      hash: fakeHash,
      ledger: 12345,
      successful: true,
      fee_charged: "100",
    };

    // Patch the Horizon.Server constructor on the imported module
    const horizonMod = await import("@stellar/stellar-sdk");
    const ServerSpy = vi.spyOn(horizonMod.Horizon, "Server").mockImplementation(() => ({
      loadAccount: vi.fn().mockResolvedValue(fakeAccount(sponsorKp.publicKey())),
      fetchTimebounds: vi.fn().mockResolvedValue(fakeTimebounds),
      submitTransaction: vi.fn().mockResolvedValue(submitResponse),
      transactions: vi.fn().mockReturnValue({
        transaction: vi.fn().mockReturnThis(),
        call: vi.fn().mockResolvedValue({ hash: fakeHash, successful: true, memo_type: undefined }),
      }),
    }) as unknown as InstanceType<typeof horizonMod.Horizon.Server>);

    const gateway = new StellarTestnetGateway(
      "https://horizon-testnet.stellar.org",
      "https://friendbot.stellar.org",
      { fetch: vi.fn().mockResolvedValue({ ok: true }) },
    );

    // Build a minimal validated scenario with no funded accounts so we skip Friendbot
    const scenario = prepareScenario({
      schemaVersion: 1,
      id: "sponsor-exec-test",
      version: 1,
      name: "Sponsor exec test",
      description: "Gateway executes sponsorship pair without real network",
      network: "testnet",
      accounts: [
        { id: "sponsor", generate: true, fund: false },
        { id: "sponsored", generate: true, fund: false },
        { id: "issuer", generate: true, fund: false },
      ],
      assets: [{ id: "xlm", type: "native" }],
      steps: [
        { id: "open", type: "beginSponsoring", sponsor: "sponsor", sponsored: "sponsored" },
        { id: "close", type: "endSponsoring", sponsored: "sponsored", beginStep: "open" },
      ],
      assertions: [
        { type: "stepSucceeded", step: "open" },
        { type: "stepSucceeded", step: "close" },
      ],
    });

    const execution = await gateway.execute(scenario);

    // beginSponsoring step should record a confirmed transaction hash
    const beginStep = execution.steps.find((s) => s.id === "open");
    expect(beginStep).toBeDefined();
    expect(beginStep?.status).toBe("passed");
    expect(beginStep?.transactionHash).toBe(fakeHash);

    // endSponsoring step should be a synthetic pass (no independent transaction)
    const endStep = execution.steps.find((s) => s.id === "close");
    expect(endStep).toBeDefined();
    expect(endStep?.status).toBe("passed");
    expect(endStep?.transactionHash).toBeUndefined();

    // Both step-level assertions should pass
    expect(execution.assertions.every((a) => a.status === "passed")).toBe(true);

    ServerSpy.mockRestore();
  });
});
