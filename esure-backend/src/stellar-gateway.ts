import {
  Asset,
  AuthClawbackEnabledFlag,
  AuthRequiredFlag,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type {
  AssertionResult,
  FriendbotRetryConfig,
  LedgerExecution,
  LedgerExecutionOptions,
  LedgerGateway,
  ScenarioAssertion,
  ScenarioAccount,
  ScenarioAsset,
  ScenarioStep,
  StepResult,
  ValidatedScenario,
} from "./domain.js";
import {
  friendbotTimeoutError,
  horizonTimeoutError,
  SafeRunError,
  StepTimeoutError,
  withTimeout,
} from "./errors.js";
import { interpretOperationCode, interpretTransactionCode, isStellarErrorRetryable } from "./stellar-error-interpreter.js";
import { isTextMemo } from "./text-memo.js";

export type { FriendbotRetryConfig };

/** Issue #224: low-cardinality retry counter keyed by fixed service + outcome labels. */
export interface GatewayRetryMetrics {
  /** Total retry attempts (not initial attempts) by service. Excludes run/account IDs. */
  retries: {
    friendbot: { succeeded: number; exhausted: number };
    horizon: { succeeded: number; exhausted: number };
  };
}

/** Mutable retry counters shared by a gateway instance (issue #224). */
export interface GatewayRetryCounters {
  friendbotSucceeded: number;
  friendbotExhausted: number;
  horizonSucceeded: number;
  horizonExhausted: number;
}

export interface StellarGatewayOptions {
  maxConcurrentFriendbotRequests?: number;
  friendbotRetry?: FriendbotRetryConfig;
  horizonRetry?: HorizonRetryConfig;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Issue #82: maximum number of concurrent Friendbot funding requests per run. */
  fundingConcurrency?: number;
  /** Issue #83: injectable clock for deterministic step-timing tests. */
  clock?: Clock;
  /**
   * Issue #281: optional abort signal observed by retry backoff sleeps
   * (Horizon retries). Lets tests abort during backoff without wall-clock
   * sleeps. Production callers leave this unset.
   */
  retrySignal?: AbortSignal;
  /**
   * Issue #4: per-request deadline applied to every individual Horizon HTTP
   * call (account loading, timebounds fetch, transaction lookup, submission).
   * When a single request exceeds this limit an AbortError is thrown, which
   * the existing retry/timeout classification logic then promotes to a
   * horizonTimeoutError. Defaults to 20 000 ms (20 s).
   * Set to 0 to disable per-request timeout (not recommended for production).
   */
  requestTimeoutMs?: number;
}

/** Issue #83: a clock abstraction so timing tests can avoid real delays. */
export interface Clock {
  /** Monotonic timestamp (ms) suitable for measuring elapsed duration. */
  monotonicNow: () => number;
  /** Wall-clock ISO-8601 timestamp suitable for display. */
  isoNow: () => string;
}

export const DEFAULT_CLOCK: Clock = {
  monotonicNow: () => performance.now(),
  isoNow: () => new Date().toISOString(),
};

/** Issue #82: default cap on concurrent Friendbot funding requests per run. */
export const DEFAULT_FUNDING_CONCURRENCY = 5;

export interface HorizonRetryConfig {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  random?: () => number;
}

export const DEFAULT_FRIENDBOT_RETRY_CONFIG = {
  maxAttempts: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 4_000,
  factor: 2,
} as const;

export const DEFAULT_HORIZON_RETRY_CONFIG = {
  maxRetries: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 4_000,
  factor: 2,
} as const;

/** Stellar minimum balance is (2 + subentries) times the protocol base reserve. */
export function minimumReserveStroops(baseReserveStroops: string, subentryCount: number): string {
  if (!/^[1-9][0-9]{0,8}$/.test(baseReserveStroops) || !Number.isSafeInteger(subentryCount) || subentryCount < 0) {
    throw new Error("Invalid minimum reserve inputs.");
  }
  return (BigInt(baseReserveStroops) * (2n + BigInt(subentryCount))).toString();
}
const DEFAULT_MAX_CONCURRENT_FRIENDBOT_REQUESTS = 5;

export function calculateRetryDelay(
  attempt: number,
  config: FriendbotRetryConfig | HorizonRetryConfig = {},
): number {
  const baseDelayMs = config.baseDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.baseDelayMs;
  const maxDelayMs = config.maxDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.maxDelayMs;
  const factor = config.factor ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.factor;
  const random = config.random ?? Math.random;

  const exponential = baseDelayMs * Math.pow(factor, Math.max(0, attempt - 1));
  const bounded = Math.min(maxDelayMs, exponential);
  return Math.floor(random() * bounded);
}

export function signalSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("The operation was aborted."));
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? new Error("The operation was aborted."));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

interface StepOutcome {
  result: StepResult;
  transactionCode?: string;
  operationCodes?: string[];
  succeeded: boolean;
}

export class StellarTestnetGateway implements LedgerGateway {
  readonly #server: Horizon.Server;
  readonly #options: StellarGatewayOptions;
  /** Issue #224: low-cardinality retry counters. Never contain account or run IDs. */
  readonly #retryCounters: GatewayRetryCounters = {
    friendbotSucceeded: 0,
    friendbotExhausted: 0,
    horizonSucceeded: 0,
    horizonExhausted: 0,
  };

  constructor(
    horizonUrl: string,
    private readonly friendbotUrl: string,
    options: StellarGatewayOptions = {},
  ) {
    const maxConcurrentFriendbotRequests = options.maxConcurrentFriendbotRequests ?? DEFAULT_MAX_CONCURRENT_FRIENDBOT_REQUESTS;
    if (!Number.isInteger(maxConcurrentFriendbotRequests) || maxConcurrentFriendbotRequests < 1 || maxConcurrentFriendbotRequests > 50) {
      throw new Error("MAX_CONCURRENT_FRIENDBOT_REQUESTS must be an integer between 1 and 50");
    }
    this.#server = new Horizon.Server(horizonUrl);
    this.#options = { ...options, maxConcurrentFriendbotRequests };
  }

  /** Issue #224: return a snapshot of retry counters with no connection or ID data. */
  getRetryMetrics(): GatewayRetryMetrics {
    return {
      retries: {
        friendbot: { succeeded: this.#retryCounters.friendbotSucceeded, exhausted: this.#retryCounters.friendbotExhausted },
        horizon: { succeeded: this.#retryCounters.horizonSucceeded, exhausted: this.#retryCounters.horizonExhausted },
      },
    };
  }

  async execute(scenario: ValidatedScenario, options: LedgerExecutionOptions = {}): Promise<LedgerExecution> {
    const accounts = new Map(scenario.accounts.map((account) => [account.id, Keypair.random()]));
    const assets = new Map(scenario.assets.map((asset) => [asset.id, this.resolveAsset(asset, accounts)]));
    /**
     * Resting offer IDs captured per manageSellOffer step, keyed by step id.
     * Creation steps record the Horizon-assigned offer ID; replacement steps
     * inherit the referenced step's ID so a later update targets the same
     * resting offer instead of placing a duplicate one.
     */
    const offerIds = new Map<string, string>();
    const steps: StepResult[] = [];
    const assertions: AssertionResult[] = [];
    const outcomes = new Map<string, StepOutcome>();
    const reserveSnapshots = new Map<string, number | Error>();

    const funded = scenario.accounts.filter((account) => account.fund);
    if (funded.length) {
      await this.performRequiredStep("fund-accounts", "fundAccounts", options, steps, async (signal) => {
        await this.fundAccounts(funded, accounts, signal, options.friendbotRetry);
        return basicStep("fund-accounts", "fundAccounts", "Test accounts funded.");
      });
    }

    const initialBalances = new Map<string, string>();
    for (const assertion of scenario.assertions) {
      if (assertion.type !== "balanceChangedBy" && assertion.type !== "feeAwareNativeBalanceDelta") continue;
      const key = balanceKey(assertion.account, assertion.asset);
      if (!initialBalances.has(key)) {
        initialBalances.set(key, await this.readBalanceOrZero(required(accounts, assertion.account).publicKey(), required(assets, assertion.asset), options, `initial-${assertion.account}-${assertion.asset}`));
      }
    }

    const clock = this.#options.clock ?? DEFAULT_CLOCK;
    for (const definition of scenario.steps) {
      const expectedFailure = scenario.assertions.find((assertion): assertion is Extract<ScenarioAssertion, { type: "stepFailedWith" }> => assertion.type === "stepFailedWith" && assertion.step === definition.id);
      const startedAt = clock.isoNow();
      const startMark = clock.monotonicNow();
      try {
        const result = await executeBounded(definition.id, options, async () => this.executeOperation(definition, accounts, assets, offerIds));
        const timed = withTiming(result, startedAt, startMark, clock);
        const outcome = { result: timed, succeeded: true } satisfies StepOutcome;
        outcomes.set(definition.id, outcome);
        for (const assertion of scenario.assertions) {
          if (assertion.type !== "minimumReserveAtStep" || assertion.step !== definition.id) continue;
          const accountId = required(accounts, assertion.account).publicKey();
          try {
            const record = await executeBounded(`reserve-${definition.id}`, options, async () =>
              this.withHorizonRetry(() => this.#server.accounts().accountId(accountId).call(), "reserve checkpoint lookup"));
            if (!Number.isInteger(record.subentry_count) || record.subentry_count < 0) throw new Error("Horizon reserve checkpoint is missing a valid subentry count.");
            reserveSnapshots.set(`${definition.id}:${assertion.account}`, record.subentry_count);
          } catch {
            reserveSnapshots.set(`${definition.id}:${assertion.account}`, new Error("Horizon reserve checkpoint could not be read."));
          }
        }
        recordStep(steps, timed, options);
      } catch (error) {
        const safe = normalizeStellarError(error, definition.id);
        const exactExpectedFailure = expectedFailure && matchesFailure(safe, expectedFailure.transactionCode, expectedFailure.operationCodes);
        const failed = withTiming(failureStep(definition, safe, Boolean(exactExpectedFailure)), startedAt, startMark, clock);
        outcomes.set(definition.id, {
          result: failed,
          succeeded: false,
          ...(safe.report.stellarTransactionCode && { transactionCode: safe.report.stellarTransactionCode }),
          ...(safe.report.stellarOperationCodes && { operationCodes: safe.report.stellarOperationCodes }),
        });
        recordStep(steps, failed, options);
        if (!exactExpectedFailure) throw safe;
      }
    }

    for (const definition of scenario.assertions) {
      try {
        const result = withSubjectRefs(await this.evaluateAssertion(definition, accounts, assets, outcomes, initialBalances, steps, offerIds, scenario.steps, options), definition);
        recordAssertion(assertions, result, options);
      } catch (error) {
        throw normalizeStellarError(error, `assert-${definition.type}`);
      }
    }
    return { steps, assertions };
  }

  private resolveAsset(definition: ScenarioAsset, accounts: Map<string, Keypair>): Asset {
    return definition.type === "native"
      ? Asset.native()
      : new Asset(definition.code, required(accounts, definition.issuer).publicKey());
  }

  private async executeOperation(definition: ScenarioStep, accounts: Map<string, Keypair>, assets: Map<string, Asset>, offerIds: Map<string, string>): Promise<StepResult> {
    if (definition.type === "changeTrust") {
      const response = await this.submit(required(accounts, definition.account), [Operation.changeTrust({ asset: required(assets, definition.asset), ...(definition.limit && { limit: definition.limit }) })]);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "payment") {
      const response = await this.submit(required(accounts, definition.from), [Operation.payment({
        destination: required(accounts, definition.to).publicKey(),
        asset: required(assets, definition.asset),
        amount: definition.amount,
      })], definition.memo);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "manageSellOffer") {
      const account = required(accounts, definition.account);
      const selling = required(assets, definition.sellingAsset);
      const buying = required(assets, definition.buyingAsset);
      const replacedOfferId = definition.replaceOfferStep !== undefined ? offerIds.get(definition.replaceOfferStep) : undefined;
      if (definition.replaceOfferStep !== undefined && replacedOfferId === undefined) {
        throw new SafeRunError({
          code: "OFFER_REFERENCE_UNAVAILABLE",
          message: `Step ${definition.id} replaces an offer whose resting offer ID was not captured earlier in this run.`,
          category: "internal",
          retryable: false,
          failedStepId: definition.id,
        });
      }
      const response = await this.submit(account, [Operation.manageSellOffer({
        selling,
        buying,
        amount: definition.amount,
        price: definition.price,
        ...(replacedOfferId !== undefined && { offerId: replacedOfferId }),
      })]);
      // Creation learns the Horizon-assigned offer ID; replacement keeps the referenced step's ID.
      const offerId = replacedOfferId ?? await this.captureCreatedOfferId(definition.id, account.publicKey(), selling, buying, definition.amount, definition.price);
      offerIds.set(definition.id, offerId);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "setIssuerFlags") {
      let setMask = 0;
      let clearMask = 0;
      if (definition.authRequired !== undefined) (definition.authRequired ? (setMask |= AuthRequiredFlag) : (clearMask |= AuthRequiredFlag));
      if (definition.clawbackEnabled !== undefined) (definition.clawbackEnabled ? (setMask |= AuthClawbackEnabledFlag) : (clearMask |= AuthClawbackEnabledFlag));
      const response = await this.submit(required(accounts, definition.account), [Operation.setOptions({
        ...(setMask && { setFlags: setMask }),
        ...(clearMask && { clearFlags: clearMask }),
      })]);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "setTrustlineAuthorization") {
      const response = await this.submit(required(accounts, definition.account), [Operation.setTrustLineFlags({
        trustor: required(accounts, definition.holder).publicKey(),
        asset: required(assets, definition.asset),
        flags: { authorized: definition.authorized },
      })]);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "clawback") {
      const response = await this.submit(required(accounts, definition.account), [Operation.clawback({
        from: required(accounts, definition.from).publicKey(),
        asset: required(assets, definition.asset),
        amount: definition.amount,
      })]);
      return transactionStep(definition.id, definition.type, response);
    }

    // Sponsorship: beginSponsoring and endSponsoring must be submitted in the
    // same transaction to satisfy the Stellar protocol requirement that every
    // beginSponsoringFutureReserves is closed by endSponsoringFutureReserves
    // within the same transaction envelope.  The gateway executes this as a
    // two-signer transaction: the sponsor signs first, the sponsored account
    // co-signs so that the endSponsoringFutureReserves operation (which has the
    // sponsored account as its source) is authorised.
    if (definition.type === "beginSponsoring") {
      const sponsorKeypair = required(accounts, definition.sponsor);
      const sponsoredKeypair = required(accounts, definition.sponsored);
      const response = await this.submitSponsorship(sponsorKeypair, sponsoredKeypair);
      return transactionStep(definition.id, definition.type, response);
    }

    if (definition.type === "endSponsoring") {
      // endSponsoring steps are executed as part of the paired beginSponsoring
      // transaction and therefore produce no independent on-chain transaction.
      // We return a synthetic passed result so the step appears in the report
      // while the actual ledger work was recorded on the begin step.
      return basicStep(definition.id, definition.type, "Sponsorship block closed (paired with beginSponsoring step).");
    }

    const path = definition.path.map((assetId) => required(assets, assetId));
    const operation = definition.type === "pathPaymentStrictReceive"
      ? Operation.pathPaymentStrictReceive({
        sendAsset: required(assets, definition.sendAsset),
        sendMax: definition.sendMax,
        destination: required(accounts, definition.to).publicKey(),
        destAsset: required(assets, definition.destAsset),
        destAmount: definition.destAmount,
        path,
      })
      : Operation.pathPaymentStrictSend({
        sendAsset: required(assets, definition.sendAsset),
        sendAmount: definition.sendAmount,
        destination: required(accounts, definition.to).publicKey(),
        destAsset: required(assets, definition.destAsset),
        destMin: definition.destMin,
        path,
      });
    const response = await this.submit(required(accounts, definition.from), [operation]);
    return transactionStep(definition.id, definition.type, response);
  }

  private async evaluateAssertion(
    definition: ScenarioAssertion,
    accounts: Map<string, Keypair>,
    assets: Map<string, Asset>,
    outcomes: Map<string, StepOutcome>,
    initialBalances: Map<string, string>,
    steps: StepResult[],
    offerIds: Map<string, string>,
    stepDefinitions: ScenarioStep[],
    options: LedgerExecutionOptions,
  ): Promise<AssertionResult> {
    switch (definition.type) {
      case "transactionMemoEquals": {
        const outcome = required(outcomes, definition.step);
        let actual: string | null = null;
        if (outcome.succeeded && outcome.result.transactionHash && outcome.result.ledger) {
          const hash = outcome.result.transactionHash;
          const transaction = await executeBounded(`assert-${definition.type}`, options, async () =>
            this.withHorizonRetry(() => this.#server.transactions().transaction(hash).call(), "transaction lookup"));
          // Only bounded text from the matching successful transaction enters a report.
          if (transaction.hash === hash && transaction.successful && transaction.memo_type === "text" && isTextMemo(transaction.memo)) actual = transaction.memo;
        }
        return comparison(definition.type, definition.memo, actual, `Text memo for step ${definition.step} matched the confirmed transaction.`);
      }
      case "balanceEquals": {
        const actual = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        return comparison(definition.type, canonicalDecimal(definition.amount), canonicalDecimal(actual), `Balance for ${definition.account}/${definition.asset} matched.`);
      }
      case "balanceChangedBy": {
        const before = required(initialBalances, balanceKey(definition.account, definition.asset));
        const after = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        return balanceDeltaAssertion(before, after, definition.amount, `Balance for ${definition.account}/${definition.asset} changed by ${canonicalDecimal(definition.amount)}.`);
      }
      case "stepSucceeded": {
        const actual = required(outcomes, definition.step).succeeded;
        return comparison(definition.type, true, actual, `Step ${definition.step} succeeded.`);
      }
      case "stepFailedWith": {
        const outcome = required(outcomes, definition.step);
        const expected = failureCode(definition.transactionCode, definition.operationCodes);
        const actual = outcome.succeeded ? "transaction_succeeded" : failureCode(outcome.transactionCode, outcome.operationCodes);
        return comparison(definition.type, expected, actual, `Step ${definition.step} failed with ${expected} as expected.`);
      }
      case "transactionConfirmed": {
        const outcome = required(outcomes, definition.step);
        const actual = Boolean(outcome.succeeded && outcome.result.transactionHash && outcome.result.ledger);
        return comparison(definition.type, true, actual, `Transaction for step ${definition.step} was confirmed.`);
      }
      case "accountExists": {
        const actual = await executeBounded(`assert-${definition.type}`, options, async () => this.accountExists(required(accounts, definition.account).publicKey()));
        return comparison(definition.type, true, actual, `Account ${definition.account} exists on Testnet.`);
      }
      case "accountMissing": {
        const result = await executeBounded(`assert-${definition.type}`, options, async () => this.accountLookupResult(required(accounts, definition.account).publicKey()));
        if (result === "not_found") return comparison(definition.type, true, true, `Account ${definition.account} is absent on Testnet as expected.`);
        if (result === "found") return comparison(definition.type, true, false, `Account ${definition.account} exists on Testnet but was expected to be absent.`);
        throw result;
      }
      case "trustlineExists":
      case "trustlineMissing": {
        const exists = await executeBounded(`assert-${definition.type}`, options, async () => this.trustlineExists(required(accounts, definition.account).publicKey(), required(assets, definition.asset)));
        const expected = definition.type === "trustlineExists";
        return comparison(definition.type, expected, exists, `Trustline ${definition.account}/${definition.asset} is ${expected ? "present" : "absent"}.`);
      }
      case "trustlineLimitEquals": {
        const actual = await executeBounded(`assert-${definition.type}`, options, async () => this.trustlineLimit(required(accounts, definition.account).publicKey(), required(assets, definition.asset)));
        if (actual === null) {
          return { type: definition.type, status: "failed", expected: canonicalDecimal(definition.limit), actual: null, message: `Trustline ${definition.account}/${definition.asset} does not exist; expected limit ${canonicalDecimal(definition.limit)}.` };
        }
        return comparison(definition.type, canonicalDecimal(definition.limit), canonicalDecimal(actual), `Trustline limit for ${definition.account}/${definition.asset} matched ${canonicalDecimal(definition.limit)}.`);
      }
      case "trustlineAuthorized": {
        const actual = await executeBounded(`assert-${definition.type}`, options, async () => this.trustlineAuthorization(required(accounts, definition.account).publicKey(), required(assets, definition.asset)));
        if (actual === null) {
          return { type: definition.type, status: "failed", expected: definition.authorized, actual: null, message: `Trustline ${definition.account}/${definition.asset} does not exist; expected authorization ${definition.authorized}.` };
        }
        return comparison(definition.type, definition.authorized, actual, `Trustline ${definition.account}/${definition.asset} authorization matched ${definition.authorized}.`);
      }
      case "offerMatches": {
        const target = stepDefinitions.find((step): step is Extract<ScenarioStep, { type: "manageSellOffer" }> => step.type === "manageSellOffer" && step.id === definition.step);
        const expected = { amount: canonicalDecimal(definition.amount), price: canonicalDecimal(definition.price) };
        if (!target) {
          return { type: definition.type, status: "failed", expected, actual: null, message: `Assertion target step ${definition.step} is not a manageSellOffer step.` };
        }
        const offers = await executeBounded(`assert-${definition.type}`, options, async () =>
          this.loadOfferRecords(required(accounts, target.account).publicKey(), required(assets, target.sellingAsset), required(assets, target.buyingAsset)));
        const offerId = offerIds.get(definition.step);
        const record = offerId !== undefined ? offers.find((candidate) => offerField(candidate, "id") === offerId) : undefined;
        const actual = record
          ? { amount: canonicalDecimal(offerField(record, "amount") ?? ""), price: canonicalDecimal(offerPriceDecimal(record) ?? "") }
          : null;
        const passed = actual !== null && JSON.stringify(actual) === JSON.stringify(expected);
        return {
          type: definition.type,
          status: passed ? "passed" : "failed",
          expected,
          actual,
          message: passed
            ? `Resting offer for step ${definition.step} reports amount ${expected.amount} and price ${expected.price}.`
            : `No resting offer for step ${definition.step} reports amount ${expected.amount} and price ${expected.price}.`,
        };
      }
      case "offerCountEquals": {
        const selling = definition.sellingAsset !== undefined ? required(assets, definition.sellingAsset) : undefined;
        const buying = definition.buyingAsset !== undefined ? required(assets, definition.buyingAsset) : undefined;
        const offers = await executeBounded(`assert-${definition.type}`, options, async () =>
          this.loadOfferRecords(required(accounts, definition.account).publicKey(), selling, buying));
        return comparison(definition.type, definition.count, offers.length, `Account ${definition.account} holds exactly ${definition.count} resting offer(s).`);
      }
      case "feeAwareNativeBalanceDelta": {
        const before = required(initialBalances, balanceKey(definition.account, definition.asset));
        const after = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        const stepResult = steps.find((s) => s.id === definition.step);
        const feeCharged = stepResult?.feeCharged;
        const feeStroops = feeCharged !== undefined ? BigInt(feeCharged) : undefined;
        const amountStroops = decimalToStroops(definition.amount);
        const expectedTotalStroops = feeStroops !== undefined ? amountStroops - feeStroops : amountStroops;
        const actualDeltaStroops = decimalToStroops(after) - decimalToStroops(before);
        const expectedEvidence: Record<string, unknown> = { amount: canonicalDecimal(definition.amount), fee: feeStroops !== undefined ? stroopsToDecimal(feeStroops) : null, total: stroopsToDecimal(expectedTotalStroops) };
        const actualEvidence: Record<string, unknown> = { delta: stroopsToDecimal(actualDeltaStroops), fee: feeStroops !== undefined ? stroopsToDecimal(feeStroops) : null };
        const passed = actualDeltaStroops === expectedTotalStroops;
        return { type: definition.type, status: passed ? "passed" : "failed", expected: expectedEvidence, actual: actualEvidence, message: passed ? `Fee-aware native balance delta for ${definition.account}/${definition.asset} matched.` : `Expected delta ${stroopsToDecimal(expectedTotalStroops)} (amount ${canonicalDecimal(definition.amount)}, fee ${feeStroops !== undefined ? stroopsToDecimal(feeStroops) : "unknown"}), received ${stroopsToDecimal(actualDeltaStroops)}.` };
      }
      case "minimumReserveAtStep": {
        const actualSubentries = required(reserveSnapshots, `${definition.step}:${definition.account}`);
        if (actualSubentries instanceof Error) throw actualSubentries;
        const expected = minimumReserveStroops(definition.baseReserveStroops, definition.subentryCount);
        const actual = minimumReserveStroops(definition.baseReserveStroops, actualSubentries);
        return comparison(definition.type,
          { baseReserveStroops: definition.baseReserveStroops, subentryCount: definition.subentryCount, minimumReserveStroops: expected },
          { baseReserveStroops: definition.baseReserveStroops, subentryCount: actualSubentries, minimumReserveStroops: actual },
          `Minimum reserve at ${definition.step} used the stated ${definition.baseReserveStroops} stroop base reserve and Horizon subentry count ${actualSubentries}.`);
      }
    }
  }

  private async performRequiredStep(id: string, type: string, options: LedgerExecutionOptions, steps: StepResult[], action: (signal: AbortSignal) => Promise<StepResult>): Promise<void> {
    const clock = this.#options.clock ?? DEFAULT_CLOCK;
    const startedAt = clock.isoNow();
    const startMark = clock.monotonicNow();
    try {
      const result = await executeBounded(id, options, action);
      recordStep(steps, withTiming(result, startedAt, startMark, clock), options);
    } catch (error) {
      const safe = normalizeStellarError(error, id);
      const failed = withTiming(failureStep({ id, type } as ScenarioStep, safe, false), startedAt, startMark, clock);
      recordStep(steps, failed, options);
      throw safe;
    }
  }

  private async fundAccounts(
    funded: ScenarioAccount[],
    accounts: Map<string, Keypair>,
    signal: AbortSignal,
    retryOverrides?: FriendbotRetryConfig,
  ): Promise<void> {
    const controller = new AbortController();
    const fundingSignal = AbortSignal.any([signal, controller.signal]);
    const concurrency = this.#options.fundingConcurrency ?? this.#options.maxConcurrentFriendbotRequests ?? DEFAULT_MAX_CONCURRENT_FRIENDBOT_REQUESTS;
    let nextAccount = 0;
    let firstError: unknown;
    let failed = false;

    const worker = async () => {
      while (!fundingSignal.aborted) {
        const account = funded[nextAccount++];
        if (!account) return;
        try {
          await this.fund(required(accounts, account.id), fundingSignal, retryOverrides);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
            controller.abort(error);
          }
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, funded.length) }, () => worker()));
    if (failed) throw firstError;
    if (signal.aborted) throw signal.reason ?? new Error("The operation was aborted.");
  }

  async fundAccount(
    publicKey: string,
    signal?: AbortSignal,
    retryOverrides?: FriendbotRetryConfig,
  ): Promise<void> {
    const url = new URL(this.friendbotUrl);
    url.searchParams.set("addr", publicKey);

    const retryConfig = {
      maxAttempts: Math.max(1, retryOverrides?.maxAttempts ?? this.#options.friendbotRetry?.maxAttempts ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.maxAttempts),
      baseDelayMs: retryOverrides?.baseDelayMs ?? this.#options.friendbotRetry?.baseDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.baseDelayMs,
      maxDelayMs: retryOverrides?.maxDelayMs ?? this.#options.friendbotRetry?.maxDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.maxDelayMs,
      factor: retryOverrides?.factor ?? this.#options.friendbotRetry?.factor ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.factor,
      random: retryOverrides?.random ?? this.#options.friendbotRetry?.random ?? Math.random,
    };

    const fetchFn = this.#options.fetch ?? fetch;
    const sleepFn = this.#options.sleep ?? signalSleep;

    let attempt = 0;
    while (attempt < retryConfig.maxAttempts) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("The operation was aborted.");
      }
      attempt += 1;

      let response: Response;
      try {
        response = await fetchFn(url, { ...(signal && { signal }) });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt >= retryConfig.maxAttempts) {
          this.#retryCounters.friendbotExhausted += 1;
          if (isTimeoutError(error)) throw friendbotTimeoutError("fund-accounts");
          throw new SafeRunError({
            code: "FRIENDBOT_UNAVAILABLE",
            message: "Friendbot could not be reached.",
            category: "network",
            retryable: true,
            failedStepId: "fund-accounts",
          });
        }
        const delay = calculateRetryDelay(attempt, retryConfig);
        await sleepFn(delay, signal);
        continue;
      }

      if (response.ok) {
        // Issue #224: a retry succeeded — count it only when attempt > 1.
        if (attempt > 1) this.#retryCounters.friendbotSucceeded += 1;
        return;
      }

      const isRetryable = response.status === 429 || response.status >= 500;
      if (!isRetryable || attempt >= retryConfig.maxAttempts) {
        if (attempt > 1) this.#retryCounters.friendbotExhausted += 1;
        if (response.status === 408 || response.status === 504) {
          throw friendbotTimeoutError("fund-accounts");
        }
        throw new SafeRunError({
          code: "FRIENDBOT_UNAVAILABLE",
          message: `Friendbot rejected the funding request with HTTP ${response.status}.`,
          category: "network",
          retryable: isRetryable,
          failedStepId: "fund-accounts",
        });
      }

      const delay = calculateRetryDelay(attempt, retryConfig);
      await sleepFn(delay, signal);
    }
  }

  private async fund(keypair: Keypair, signal: AbortSignal, retryOverrides?: FriendbotRetryConfig): Promise<void> {
    return this.fundAccount(keypair.publicKey(), signal, retryOverrides);
  }


  private async submit(source: Keypair, operations: Array<
    ReturnType<typeof Operation.payment> |
    ReturnType<typeof Operation.changeTrust> |
    ReturnType<typeof Operation.manageSellOffer> |
    ReturnType<typeof Operation.pathPaymentStrictReceive> |
    ReturnType<typeof Operation.pathPaymentStrictSend> |
    ReturnType<typeof Operation.setOptions> |
    ReturnType<typeof Operation.setTrustLineFlags> |
    ReturnType<typeof Operation.clawback>
  >, memo?: string) {
    const account = await this.withHorizonRetry(() => this.#server.loadAccount(source.publicKey()), "account loading");
    const timebounds = await this.withHorizonRetry(() => this.#server.fetchTimebounds(60), "transaction submission");
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET, timebounds });
    if (memo !== undefined) builder.addMemo(Memo.text(memo));
    for (const operation of operations) builder.addOperation(operation);
    const transaction = builder.build();
    transaction.sign(source);
    return this.withHorizonRetry(() => this.#server.submitTransaction(transaction), "transaction submission");
  }

  /**
   * Submit a sponsored-reserve transaction as defined by the Stellar
   * sponsorship protocol (CAP-0033).  The transaction contains exactly two
   * operations in the required order:
   *   1. BeginSponsoringFutureReserves  (source = sponsor)
   *   2. EndSponsoringFutureReserves    (source = sponsored)
   *
   * Both signers must co-sign so that the sponsored-account source operation
   * is authorised.  On success the sponsor will pay the base reserve for any
   * entries created between the two operations in this transaction.
   *
   * Testnet scope: uses Networks.TESTNET and Friendbot-funded accounts.
   */
  private async submitSponsorship(
    sponsorKeypair: Keypair,
    sponsoredKeypair: Keypair,
  ): Promise<Horizon.HorizonApi.SubmitTransactionResponse> {
    const account = await this.withHorizonRetry(() => this.#server.loadAccount(sponsorKeypair.publicKey()), "account loading");
    const timebounds = await this.withHorizonRetry(() => this.#server.fetchTimebounds(60), "transaction submission");
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET, timebounds });
    builder.addOperation(
      Operation.beginSponsoringFutureReserves({ sponsoredId: sponsoredKeypair.publicKey() }),
    );
    builder.addOperation(
      Operation.endSponsoringFutureReserves({ source: sponsoredKeypair.publicKey() }),
    );
    const transaction = builder.build();
    transaction.sign(sponsorKeypair, sponsoredKeypair);
    return this.withHorizonRetry(() => this.#server.submitTransaction(transaction), "transaction submission");
  }

  private async readBalanceOrZero(publicKey: string, asset: Asset, options: LedgerExecutionOptions, stepId: string): Promise<string> {
    try {
      return await executeBounded(stepId, options, async () => {
        try { return await this.balance(publicKey, asset); }
        catch (error) { if (isNotFound(error)) return "0"; throw error; }
      });
    } catch (error) {
      throw normalizeStellarError(error, stepId);
    }
  }

  private async balance(publicKey: string, asset: Asset): Promise<string> {
    const account = await this.withHorizonRetry(() => this.#server.loadAccount(publicKey), "account loading");
    const found = account.balances.find((balance) => asset.isNative()
      ? balance.asset_type === "native"
      : "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
    return found?.balance ?? "0";
  }

  private async accountExists(publicKey: string): Promise<boolean> {
    try { await this.withHorizonRetry(() => this.#server.loadAccount(publicKey), "account loading"); return true; }
    catch (error) { if (isNotFound(error)) return false; throw error; }
  }

  /** Returns "found", "not_found", or rethrows if the error is not a 404. */
  private async accountLookupResult(publicKey: string): Promise<"found" | "not_found" | Error> {
    try { await this.withHorizonRetry(() => this.#server.loadAccount(publicKey), "account loading"); return "found"; }
    catch (error) { if (isNotFound(error)) return "not_found"; throw error; }
  }

  private async trustlineExists(publicKey: string, asset: Asset): Promise<boolean> {
    const account = await this.withHorizonRetry(() => this.#server.loadAccount(publicKey), "account loading");
    return account.balances.some((balance) => "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
  }

  /** Returns the trustline limit as a decimal string, or null if the trustline does not exist. */
  private async trustlineLimit(publicKey: string, asset: Asset): Promise<string | null> {
    try {
      const account = await this.withHorizonRetry(() => this.#server.loadAccount(publicKey), "account loading");
      const found = account.balances.find((balance) => "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
      if (!found || !("limit" in found)) return null;
      return (found as { limit: string }).limit;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** Returns the trustline authorization state as a boolean, or null when the trustline (or account) does not exist. */
  private async trustlineAuthorization(publicKey: string, asset: Asset): Promise<boolean | null> {
    try {
      const account = await this.withHorizonRetry(() => this.#server.loadAccount(publicKey), "account loading");
      const found = account.balances.find((balance) => "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
      if (!found) return null;
      const record = found as Record<string, unknown>;
      return record.authorized === undefined ? true : record.authorized === true;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Reads one bounded page of a Testnet account's resting offers from Horizon,
   * optionally restricted to a single selling/buying asset pair. Retries and
   * sanitization follow the shared Horizon retry path.
   */
  private async loadOfferRecords(publicKey: string, selling?: Asset, buying?: Asset): Promise<Record<string, unknown>[]> {
    return this.withHorizonRetry(async () => {
      let builder = this.#server.offers().forAccount(publicKey);
      if (selling) builder = builder.selling(selling);
      if (buying) builder = builder.buying(buying);
      const page = await builder.limit(200).call() as unknown as { records?: unknown[] };
      return (page.records ?? []).filter(isRecord);
    }, "offer lookup");
  }

  /**
   * Learns the Horizon-assigned offer ID for a freshly created resting offer.
   * Horizon indexes offers asynchronously, so the lookup is retried for a
   * bounded number of attempts with short delays before failing sanitized.
   */
  private async captureCreatedOfferId(stepId: string, publicKey: string, selling: Asset, buying: Asset, amount: string, price: string): Promise<string> {
    const sleepFn = this.#options.sleep ?? signalSleep;
    for (let attempt = 1; attempt <= OFFER_INDEX_WAIT.attempts; attempt += 1) {
      const offers = await this.loadOfferRecords(publicKey, selling, buying);
      const match = offers.find((record) =>
        canonicalDecimal(offerField(record, "amount") ?? "") === canonicalDecimal(amount)
        && canonicalDecimal(offerPriceDecimal(record) ?? "") === canonicalDecimal(price));
      const id = match !== undefined ? offerField(match, "id") : undefined;
      if (id !== undefined) return id;
      if (attempt < OFFER_INDEX_WAIT.attempts) await sleepFn(OFFER_INDEX_WAIT.delayMs);
    }
    throw new SafeRunError({
      code: "OFFER_NOT_OBSERVED",
      message: `Step ${stepId} placed an offer that Horizon has not reported yet. This may be a temporary Testnet indexing delay. Try again.`,
      category: "network",
      retryable: true,
      failedStepId: stepId,
    });
  }

  private async withHorizonRetry<T>(
    operation: () => Promise<T>,
    request: "transaction submission" | "account loading" | "transaction lookup" | "offer lookup",
  ): Promise<T> {
    const config = {
      maxRetries: Math.max(0, this.#options.horizonRetry?.maxRetries ?? DEFAULT_HORIZON_RETRY_CONFIG.maxRetries),
      baseDelayMs: this.#options.horizonRetry?.baseDelayMs ?? DEFAULT_HORIZON_RETRY_CONFIG.baseDelayMs,
      maxDelayMs: this.#options.horizonRetry?.maxDelayMs ?? DEFAULT_HORIZON_RETRY_CONFIG.maxDelayMs,
      factor: this.#options.horizonRetry?.factor ?? DEFAULT_HORIZON_RETRY_CONFIG.factor,
      random: this.#options.horizonRetry?.random ?? Math.random,
    };
    const sleepFn = this.#options.sleep ?? signalSleep;

    // Issue #4: per-request deadline. 0 means disabled.
    const requestTimeoutMs =
      this.#options.requestTimeoutMs !== undefined
        ? this.#options.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;

    let retries = 0;

    while (true) {
      try {
        // Wrap each individual attempt with a bounded deadline so a stalled
        // Horizon connection does not block indefinitely. The AbortController
        // is scoped to this single attempt — it does not cancel the outer run.
        const result = await withRequestTimeout(operation, requestTimeoutMs, request);
        // Issue #224: if we retried at least once and eventually succeeded, count it.
        if (retries > 0) this.#retryCounters.horizonSucceeded += 1;
        return result;
      } catch (error) {
        if (!isRetryableHorizonError(error)) {
          if (isTimeoutError(error)) throw horizonTimeoutError(request);
          throw error;
        }
        if (retries >= config.maxRetries) {
          // Issue #224: retries were attempted but all exhausted.
          if (retries > 0) this.#retryCounters.horizonExhausted += 1;
          if (isTimeoutError(error)) throw horizonTimeoutError(request);
          throw new SafeRunError({
            code: "HORIZON_UNAVAILABLE",
            message: `Horizon request failed after ${retries} retries.`,
            category: "network",
            retryable: true,
          });
        }
        retries += 1;
        const delay = calculateRetryDelay(retries, config);
        // Issue #281: route backoff through the injected sleep so a
        // controllable-clock harness can advance time deterministically.
        await sleepFn(delay, this.#options.retrySignal);
      }
    }
  }
}

/**
 * Issue #4: wrap a single Horizon request with a bounded per-request timeout.
 * Uses AbortController so the underlying fetch/SDK call is cancelled on
 * expiry, distinguishable from a full run-level timeout.
 *
 * When `timeoutMs` is 0 the operation runs without a deadline (useful in tests
 * that inject a fake sleep and want full control over timing).
 */
async function withRequestTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  request: string,
): Promise<T> {
  if (timeoutMs <= 0) return operation();

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      // Produce an error that isTimeoutError() recognises.
      const err = Object.assign(new Error(`${request} timed out after ${timeoutMs}ms`), {
        name: "TimeoutError",
      });
      reject(err);
    }, timeoutMs);
    // Don't prevent the process from exiting while waiting.
    if (timer.unref) timer.unref();
  });

  try {
    return await Promise.race([operation(), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Abort the in-flight request if the operation won the race (clean up).
    controller.abort();
  }
}

async function executeBounded<T>(stepId: string, options: LedgerExecutionOptions, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (options.signal?.aborted) throw new SafeRunError({ code: "RUN_TIMEOUT", message: "The run was cancelled after reaching its execution limit.", category: "timeout", retryable: true, failedStepId: stepId });
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  return withTimeout(action(signal), options.stepTimeoutMs ?? 30_000, () => new StepTimeoutError(stepId, options.stepTimeoutMs ?? 30_000), () => controller.abort());
}

function recordStep(steps: StepResult[], result: StepResult, options: LedgerExecutionOptions): void { steps.push(result); options.onStep?.(structuredClone(result)); }

/** Issue #83: attach start/completion timestamps and monotonic elapsed duration to a step result. */
function withTiming(result: StepResult, startedAt: string, startMark: number, clock: Clock): StepResult {
  const completedAt = clock.isoNow();
  const durationMs = Math.max(0, clock.monotonicNow() - startMark);
  return { ...result, startedAt, completedAt, durationMs };
}
function recordAssertion(assertions: AssertionResult[], result: AssertionResult, options: LedgerExecutionOptions): void { assertions.push(result); options.onAssertion?.(structuredClone(result)); }
function withAssertionSubject(result: AssertionResult, definition: ScenarioAssertion): AssertionResult {
  if ("account" in definition && "asset" in definition) return { ...result, subject: { account: definition.account, asset: definition.asset } };
  if ("account" in definition) return { ...result, subject: { account: definition.account } };
  if ("step" in definition) return { ...result, subject: { step: definition.step } };
  return result;
}
function basicStep(id: string, type: string, message: string): StepResult { return { id, type, status: "passed", message }; }
function transactionStep(id: string, type: string, response: Horizon.HorizonApi.SubmitTransactionResponse): StepResult {
  const responseRecord = response as unknown as Record<string, unknown>;
  const feeCharged = typeof responseRecord.fee_charged === "string" ? responseRecord.fee_charged : undefined;
  return { id, type, status: "passed", transactionHash: response.hash, ledger: response.ledger, ...(feeCharged !== undefined && { feeCharged }), message: "Transaction confirmed on Stellar Testnet." };
}

function failureStep(definition: Pick<ScenarioStep, "id" | "type">, safe: SafeRunError, expected: boolean): StepResult {
  return {
    id: definition.id, type: definition.type, status: expected ? "passed" : "failed",
    ...(safe.report.stellarTransactionCode && { stellarTransactionCode: safe.report.stellarTransactionCode }),
    ...(safe.report.stellarOperationCodes && { stellarOperationCodes: safe.report.stellarOperationCodes }),
    message: expected ? `Operation failed with ${failureCode(safe.report.stellarTransactionCode, safe.report.stellarOperationCodes)} as expected.` : safe.report.message,
  };
}

function comparison(type: AssertionResult["type"], expected: AssertionResult["expected"], actual: AssertionResult["actual"], success: string): AssertionResult {
  const passed = JSON.stringify(actual) === JSON.stringify(expected);
  return { type, status: passed ? "passed" : "failed", expected, actual, message: passed ? success : `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}.` };
}

/**
 * Issue #84: attach bounded optional subject references from the assertion
 * definition onto the result so clients can identify what was tested.
 */
function withSubjectRefs(result: AssertionResult, definition: ScenarioAssertion): AssertionResult {
  const refs: { account?: string; asset?: string; step?: string } = {};
  if ("account" in definition) refs.account = definition.account;
  if ("asset" in definition) refs.asset = definition.asset;
  if ("step" in definition) refs.step = definition.step;
  return Object.keys(refs).length ? { ...result, ...refs } : result;
}

export function balanceDeltaAssertion(before: string, after: string, expectedDelta: string, success: string): AssertionResult {
  const actual = stroopsToDecimal(decimalToStroops(after) - decimalToStroops(before));
  return comparison("balanceChangedBy", canonicalDecimal(expectedDelta), actual, success);
}

export function matchesFailure(error: unknown, transactionCode: string, operationCodes: string[]): boolean {
  if (!(error instanceof SafeRunError)) return false;
  return error.report.stellarTransactionCode === transactionCode && JSON.stringify(error.report.stellarOperationCodes ?? []) === JSON.stringify(operationCodes);
}

export function isExpectedMissingTrustlineError(error: unknown): boolean { return matchesFailure(error, "tx_failed", ["op_no_trust"]); }

export function normalizeStellarError(error: unknown, failedStepId: string): SafeRunError {
  if (error instanceof SafeRunError) { if (!error.report.failedStepId) error.report.failedStepId = failedStepId; return error; }
  const codes = extractStellarResultCodes(error);
  if (codes) {
    const txInterpretation = interpretTransactionCode(codes.transactionCode);
    const retryable = isStellarErrorRetryable(codes.transactionCode, codes.operationCodes);
    const firstOpCode = codes.operationCodes[0];
    const opSummary = firstOpCode ? ` ${interpretOperationCode(firstOpCode).summary}.` : "";
    const message = `Stellar rejected step ${failedStepId}: ${txInterpretation.summary}.${opSummary}`;
    return new SafeRunError({ code: "STELLAR_TRANSACTION_FAILED", message, category: "stellar", retryable, failedStepId, stellarTransactionCode: codes.transactionCode, stellarOperationCodes: codes.operationCodes });
  }
  return new SafeRunError({ code: "NETWORK_UNAVAILABLE", message: `Stellar network execution failed during step ${failedStepId}. Internal details were removed.`, category: "network", retryable: true, failedStepId });
}

function extractStellarResultCodes(error: unknown): { transactionCode: string; operationCodes: string[] } | undefined {
  if (!isRecord(error)) return undefined;
  const response = isRecord(error.response) ? error.response : undefined;
  const data = response && isRecord(response.data) ? response.data : undefined;
  const extras = data && isRecord(data.extras) ? data.extras : undefined;
  const resultCodes = extras && isRecord(extras.result_codes) ? extras.result_codes : undefined;
  const transactionCode = resultCodes && safeCode(resultCodes.transaction);
  if (!transactionCode) return undefined;
  const operationCodes = Array.isArray(resultCodes?.operations) ? resultCodes.operations.map(safeCode).filter((value): value is string => Boolean(value)).slice(0, 100) : [];
  return { transactionCode, operationCodes };
}

function required<K, V>(map: Map<K, V>, key: K): V { const value = map.get(key); if (value === undefined) throw new Error(`Validated reference was unavailable: ${String(key)}`); return value; }
function balanceKey(account: string, asset: string): string { return `${account}\u0000${asset}`; }
function failureCode(transaction?: string, operations?: string[]): string { return `${transaction ?? "no_transaction_code"}/${operations?.join(",") || "no_operation_code"}`; }

/** Bounded Horizon indexing wait applied when learning a newly created offer's ID. */
const OFFER_INDEX_WAIT = { attempts: 6, delayMs: 500 } as const;

/** Reads a scalar offer field as a decimal string when Horizon reports one. */
function offerField(record: Record<string, unknown>, field: "id" | "amount" | "price"): string | undefined {
  const value = record[field];
  if (typeof value === "string") return value;
  return typeof value === "number" ? String(value) : undefined;
}

/** Offer price as a decimal string, falling back to the reported rational price. */
function offerPriceDecimal(record: Record<string, unknown>): string | undefined {
  const price = offerField(record, "price");
  if (price !== undefined) return price;
  const ratio = isRecord(record.price_r) ? record.price_r : undefined;
  const numerator = typeof ratio?.n === "number" ? ratio.n : undefined;
  const denominator = typeof ratio?.d === "number" ? ratio.d : undefined;
  if (numerator === undefined || denominator === undefined || denominator <= 0) return undefined;
  return stroopsToDecimal((BigInt(numerator) * 10_000_000n) / BigInt(denominator));
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null; }
function safeCode(value: unknown): string | undefined { return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : undefined; }
function isNotFound(error: unknown): boolean { return isRecord(error) && isRecord(error.response) && error.response.status === 404; }
function isTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const response = isRecord(error.response) ? error.response : undefined;
  if (response?.status === 408 || response?.status === 504) return true;
  const code = typeof error.code === "string" ? error.code.toUpperCase() : "";
  const name = typeof error.name === "string" ? error.name.toLowerCase() : "";
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return ["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code)
    || name === "timeouterror"
    || name === "aborterror"
    || message.includes("timeout")
    || message.includes("timed out");
}
function isRetryableHorizonError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const response = isRecord(error.response) ? error.response : undefined;
  const status = response?.status;
  if (status === 429 || status === 503) return true;
  if (typeof status === "number") return false;
  const code = typeof error.code === "string" ? error.code.toUpperCase() : "";
  const name = typeof error.name === "string" ? error.name.toLowerCase() : "";
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return ["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code)
    || name === "timeouterror"
    || message.includes("timeout")
    || message.includes("timed out");
}

export function canonicalDecimal(value: string): string {
  const [integer = "0", fraction = ""] = value.split(".");
  const normalizedInteger = integer.replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction.replace(/0+$/, "");
  return normalizedFraction ? `${normalizedInteger}.${normalizedFraction}` : normalizedInteger;
}
function decimalToStroops(value: string): bigint { if (!/^-?\d+(?:\.\d{1,7})?$/.test(value)) throw new Error("Balance must be a decimal with at most seven places"); const negative = value.startsWith("-"); const absolute = negative ? value.slice(1) : value; const [integer = "0", fraction = ""] = absolute.split("."); const stroops = BigInt(integer) * 10_000_000n + BigInt(fraction.padEnd(7, "0")); return negative ? -stroops : stroops; }
function stroopsToDecimal(value: bigint): string { const sign = value < 0n ? "-" : ""; const absolute = value < 0n ? -value : value; const integer = absolute / 10_000_000n; const fraction = (absolute % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, ""); return `${sign}${integer}${fraction ? `.${fraction}` : ""}`; }
