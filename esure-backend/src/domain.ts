export type RunStatus = "requested" | "validating" | "running" | "passed" | "failed";
export type StepStatus = "passed" | "failed";

/**
 * Bounded set of operation categories derivable from a scenario's steps and
 * assertions without executing it. This lets dashboard clients filter by
 * category without re-parsing step/assertion lists or inferring meaning from
 * free-text names and descriptions.
 *
 * Values:
 *   - "payment"           – at least one payment step is present
 *   - "trust"             – at least one changeTrust step is present
 *   - "offer"             – at least one manageSellOffer step is present
 *   - "path-payment"      – at least one pathPaymentStrictReceive or pathPaymentStrictSend step
 *   - "issuer-controls"   – at least one issuer-flag step (setIssuerFlags,
 *                           setTrustlineAuthorization, or clawback)
 *   - "failure-assertion" – at least one stepFailedWith assertion is present
 */
export type ScenarioCategory = "payment" | "trust" | "offer" | "path-payment" | "issuer-controls" | "failure-assertion" | "sponsorship";

export interface ScenarioSummary {
  id: string;
  version: number;
  name: string;
  description: string;
  contentHash: string;
  /** First published timestamp; omitted by bundled (non-persistent) catalogue responses. */
  publishedAt?: string;
  /** Latest published timestamp; omitted by bundled (non-persistent) catalogue responses. */
  updatedAt?: string;
  /** Total immutable published versions; omitted by bundled (non-persistent) catalogue responses. */
  versionCount?: number;
  /** Bounded categories derived from the scenario's validated operations and assertions (issue #230). */
  categories: ScenarioCategory[];
}

export interface ScenarioAccount {
  id: string;
  generate: true;
  fund: boolean;
}

export type ScenarioAsset =
  | { id: string; type: "native" }
  | { id: string; type: "issued"; code: string; issuer: string };

export type ScenarioStep =
  | { id: string; type: "changeTrust"; account: string; asset: string; limit?: string }
  | { id: string; type: "payment"; from: string; to: string; asset: string; amount: string; memo?: string }
  /**
   * Places or updates a sell offer. When `replaceOfferStep` is omitted the
   * operation creates a new resting offer. When present, it must reference an
   * earlier `manageSellOffer` step on the same account with the same selling
   * and buying assets: the runner reuses that step's resting offer ID so
   * Stellar replaces the offer (updated amount and price) instead of creating
   * a second resting offer.
   */
  | { id: string; type: "manageSellOffer"; account: string; sellingAsset: string; buyingAsset: string; amount: string; price: string; replaceOfferStep?: string }
  | { id: string; type: "pathPaymentStrictReceive"; from: string; to: string; sendAsset: string; sendMax: string; destAsset: string; destAmount: string; path: string[] }
  | {
      id: string;
      type: "pathPaymentStrictSend";
      from: string;
      to: string;
      sendAsset: string;
      /** Exact amount of `sendAsset` debited from `from` (integer string in asset units). */
      sendAmount: string;
      destAsset: string;
      /** Minimum acceptable amount of `destAsset` credited to `to` (integer string in asset units). */
      destMin: string;
      path: string[];
      memo?: string;
    }
  /** Issuer sets or clears account-level authorization flags (AUTH_REQUIRED / AUTH_CLAWBACK_ENABLED). At least one flag must be present. */
  | { id: string; type: "setIssuerFlags"; account: string; authRequired?: boolean; clawbackEnabled?: boolean }
  /** Issuer authorizes or revokes a holder trustline (setTrustlineFlags authorized). `account` must be the asset issuer. */
  | { id: string; type: "setTrustlineAuthorization"; account: string; holder: string; asset: string; authorized: boolean }
  /** Issuer claws back an issued-asset amount from a holder. `account` must be the asset issuer and must have enabled clawback. */
  | { id: string; type: "clawback"; account: string; from: string; asset: string; amount: string }
  /**
   * Sponsor begins reserve sponsorship for a subsequent operation sequence.
   * The sponsoring account pays the base reserve for all entries created
   * between this step and the paired `endSponsoring` step.
   * Both steps must reference the same transaction (paired by `endStep`).
   */
  | { id: string; type: "beginSponsoring"; sponsor: string; sponsored: string }
  /**
   * Closes a reserve sponsorship block opened by a `beginSponsoring` step.
   * `sponsored` must match the `sponsored` account in the paired begin step.
   */
  | { id: string; type: "endSponsoring"; sponsored: string; beginStep: string };

export type ScenarioAssertion =
  | { type: "transactionMemoEquals"; step: string; memo: string }
  | { type: "balanceEquals" | "balanceChangedBy"; account: string; asset: string; amount: string }
  | { type: "stepSucceeded" | "transactionConfirmed"; step: string }
  | { type: "stepFailedWith"; step: string; transactionCode: string; operationCodes: string[] }
  | { type: "trustlineExists" | "trustlineMissing"; account: string; asset: string }
  | { type: "trustlineLimitEquals"; account: string; asset: string; limit: string }
  | { type: "trustlineAuthorized"; account: string; asset: string; authorized: boolean }
  | { type: "accountExists" | "accountMissing"; account: string }
  | { type: "feeAwareNativeBalanceDelta"; account: string; asset: string; amount: string; step: string }
  /** Reads the resting offer placed or replaced by a manageSellOffer step from Horizon and compares its amount and price exactly (canonical decimals). */
  | { type: "offerMatches"; step: string; amount: string; price: string }
  /** Counts the account's resting offers, optionally restricted to one selling/buying asset pair; both asset filters must be present together or omitted together. */
  | { type: "offerCountEquals"; account: string; sellingAsset?: string; buyingAsset?: string; count: number };

export interface ScenarioDefinition {
  schemaVersion: 1;
  id: string;
  version: number;
  name: string;
  description: string;
  network: "testnet";
  accounts: ScenarioAccount[];
  assets: ScenarioAsset[];
  steps: ScenarioStep[];
  assertions: ScenarioAssertion[];
}

export interface ValidatedScenario extends ScenarioDefinition {
  contentHash: string;
}

/** @deprecated Use ValidatedScenario. Kept for gateway adapters during Schema v1 migration. */
export type Scenario = ValidatedScenario;

export interface StepResult {
  id: string;
  type: string;
  status: StepStatus;
  transactionHash?: string;
  ledger?: number;
  /** Actual fee charged for this transaction in stroops (integer string). Present only when fee evidence is available from the confirmed transaction. */
  feeCharged?: string;
  stellarTransactionCode?: string;
  stellarOperationCodes?: string[];
  message: string;
  /**
   * Issue #83: step timing evidence. These fields are additive — older
   * reports without them remain valid, and consumers must treat them as
   * optional. `startedAt`/`completedAt` are ISO-8601 timestamps suitable for
   * display; `durationMs` is derived from a monotonic clock
   * (`performance.now()`) and is therefore safe to use for measuring
   * elapsed time even if the system clock changes mid-run.
   */
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}

export type AssertionValue = string | boolean | number | null | Record<string, unknown> | unknown[];

export interface AssertionResult {
  type: ScenarioAssertion["type"];
  status: StepStatus;
  expected: AssertionValue;
  actual: AssertionValue;
  message: string;
  subject?: {
    account?: string;
    asset?: string;
    step?: string;
  };
}

export type RunErrorCategory = "stellar" | "network" | "timeout" | "capacity" | "validation" | "internal";

export interface RunError {
  code: string;
  message: string;
  category: RunErrorCategory;
  retryable: boolean;
  failedStepId?: string;
  stellarTransactionCode?: string;
  stellarOperationCodes?: string[];
}

export interface RunSummary {
  stepsPassed: number;
  stepsFailed: number;
  assertionsPassed: number;
  assertionsFailed: number;
}

export interface RunReport {
  id: string;
  scenarioId: string;
  scenarioVersion: number;
  scenarioSchemaVersion: 1;
  scenarioContentHash: string;
  network: "testnet";
  status: RunStatus;
  createdAt: string;
  completedAt?: string;
  expiresAt?: string;
  steps: StepResult[];
  assertions: AssertionResult[];
  summary: RunSummary;
  error?: RunError;
}

export interface LedgerExecution {
  steps: StepResult[];
  assertions: AssertionResult[];
}

export interface FriendbotRetryConfig {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  random?: () => number;
}

export interface LedgerGateway {
  execute(scenario: ValidatedScenario, options?: LedgerExecutionOptions): Promise<LedgerExecution>;
}

export interface LedgerExecutionOptions {
  signal?: AbortSignal;
  stepTimeoutMs?: number;
  onStep?: (step: StepResult) => void;
  onAssertion?: (assertion: AssertionResult) => void;
  friendbotRetry?: FriendbotRetryConfig;
}

/** Persisted or in-flight run record shape used by run stores and the run service. */
export type RunRecord = RunReport;
