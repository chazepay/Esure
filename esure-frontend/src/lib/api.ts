export interface ScenarioSummary {
  id: string;
  version: number;
  name: string;
  description: string;
  contentHash: string;
  publishedAt?: string;
  updatedAt?: string;
  versionCount?: number;
  tags?: string[];
}

export interface ScenarioVersionSummary {
  version: number;
  schemaVersion: number;
  contentHash: string;
  createdAt: string;
}

export interface ScenarioVersionHistory {
  items: ScenarioVersionSummary[];
  nextCursor?: number;
}

export interface ScenarioPreviewEntry {
  id?: string;
  type: string;
  [key: string]: string | string[] | undefined;
}

export interface ScenarioPreview {
  id: string;
  version: number;
  steps: ScenarioPreviewEntry[];
  assertions: ScenarioPreviewEntry[];
}

export type RunStatus = "requested" | "validating" | "running" | "passed" | "failed";

export interface StepResult {
  id: string;
  type: string;
  status: "passed" | "failed";
  transactionHash?: string;
  ledger?: number;
  timestamp?: string;
  durationMs?: number;
  stellarTransactionCode?: string;
  stellarOperationCodes?: string[];
  message: string;
}

export interface AssertionResult {
  type: string;
  status: "passed" | "failed";
  account?: string;
  asset?: string;
  step?: string;
  expected: JsonValue;
  actual: JsonValue;
  message: string;
  subject?: {
    account?: string;
    asset?: string;
    step?: string;
  };
  account?: string;
  asset?: string;
  step?: string;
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
  feeCharged?: string | null;
  steps: StepResult[];
  assertions: AssertionResult[];
  summary: {
    stepsPassed: number;
    stepsFailed: number;
    assertionsPassed: number;
    assertionsFailed: number;
  };
  error?: {
    code: string;
    message: string;
    category: "stellar" | "network" | "timeout" | "capacity" | "validation" | "internal";
    retryable: boolean;
    failedStepId?: string;
    stellarTransactionCode?: string;
    stellarOperationCodes?: string[];
  };
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface AssertionComparison {
  statusChanged: boolean;
  expectedChanged: boolean;
  actualChanged: boolean;
  changed: boolean;
}

export function deterministicJsonString(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(deterministicJsonString).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${deterministicJsonString(value[key]!)}`).join(",")}}`;
}

export function jsonValuesEqual(left: JsonValue, right: JsonValue): boolean {
  return deterministicJsonString(left) === deterministicJsonString(right);
}

export function compareAssertionEvidence(
  previous: AssertionResult | undefined,
  current: AssertionResult,
): AssertionComparison {
  if (!previous) {
    return { statusChanged: false, expectedChanged: false, actualChanged: false, changed: false };
  }
  const statusChanged = previous.status !== current.status;
  const expectedChanged = !jsonValuesEqual(previous.expected, current.expected);
  const actualChanged = !jsonValuesEqual(previous.actual, current.actual);
  return { statusChanged, expectedChanged, actualChanged, changed: statusChanged || expectedChanged || actualChanged };
}

const validatedSubjectRef = /^[a-z][a-z0-9-]{0,63}$/;

export function assertionSubjectKey(assertion: AssertionResult): string | undefined {
  const subject = assertion.subject;
  const refs = {
    account: assertion.account ?? subject?.account,
    asset: assertion.asset ?? subject?.asset,
    step: assertion.step ?? subject?.step,
  };
  const parts = (["account", "asset", "step"] as const)
    .filter((key) => {
      const value = refs[key];
      return typeof value === "string" && validatedSubjectRef.test(value);
    })
    .map((key) => `${key}=${refs[key]}`);
  return parts.length ? parts.join("|") : undefined;
}

export function findMatchingAssertion(
  previousAssertions: AssertionResult[] | undefined,
  currentAssertion: AssertionResult,
  currentIndex: number,
  currentAssertions?: AssertionResult[],
): AssertionResult | undefined {
  if (!previousAssertions) return undefined;

  const key = assertionSubjectKey(currentAssertion);
  if (key) {
    return previousAssertions.find((candidate) =>
      candidate.type === currentAssertion.type && assertionSubjectKey(candidate) === key
    );
  }

  const currentOccurrenceSource = currentAssertions ?? previousAssertions;
  const occurrence = currentOccurrenceSource
    .slice(0, currentIndex)
    .filter((candidate) => candidate.type === currentAssertion.type)
    .length;
  return previousAssertions
    .filter((candidate) => candidate.type === currentAssertion.type)[occurrence];
}

interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function listScenarios(signal?: AbortSignal): Promise<ScenarioSummary[]> {
  const data = await request("/api/backend/api/v1/scenarios", { signal }, isScenarioList);
  return data.items;
}

export function getScenario(scenarioId: string, signal?: AbortSignal): Promise<ScenarioPreview> {
  return request<ScenarioPreview>(`/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}`, { signal });
}

export function startRun(scenarioId: string): Promise<RunReport> {
  return request<RunReport>("/api/backend/api/v1/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ scenarioId, scenarioVersion, inputs: {} }),
  }, isRunReport);
}

export function getRun(runId: string, signal?: AbortSignal): Promise<RunReport> {
  return request(`/api/backend/api/v1/runs/${encodeURIComponent(runId)}`, { signal }, isRunReport);
}

export function downloadReport(runId: string, signal?: AbortSignal): Promise<RunReport> {
  return request(`/api/backend/api/v1/runs/${encodeURIComponent(runId)}/report`, { signal }, isRunReport);
}

const invalidResponseMessage = "The server returned an invalid response. Please try again.";

async function request<T>(url: string, init: RequestInit | undefined, validate: (data: unknown) => data is T): Promise<T> {
  const response = await fetch(url, { ...init, headers: { accept: "application/json", ...init?.headers } });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    if (response.ok) throw new ApiError(invalidResponseMessage, "INVALID_RESPONSE", response.status);
    data = null;
  }

  if (!response.ok) {
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
      const error = isRecord(data) && isRecord(data.error) ? data.error : null;
      throw new RateLimitError(
        error && typeof error.message === "string" ? error.message : "Too many requests. Please wait before trying again.",
        response.status,
        retryAfterSeconds,
      );
    }
    const error = isRecord(data) && isRecord(data.error) ? data.error : null;
    throw new ApiError(
      error && typeof error.message === "string" ? error.message : "The request failed.",
      error && typeof error.code === "string" ? error.code : "UNKNOWN_ERROR",
      response.status,
    );
  }
  if (!validate(data)) throw new ApiError(invalidResponseMessage, "INVALID_RESPONSE", response.status);
  return data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isScenarioSummary(value: unknown): value is ScenarioSummary {
  return isRecord(value)
    && isString(value.id)
    && isNonNegativeInteger(value.version)
    && value.version > 0
    && isString(value.name)
    && isString(value.description)
    && isString(value.contentHash)
    && (value.publishedAt === undefined || isString(value.publishedAt))
    && (value.updatedAt === undefined || isString(value.updatedAt))
    && (value.versionCount === undefined || isNonNegativeInteger(value.versionCount));
}

function isScenarioList(value: unknown): value is { items: ScenarioSummary[] } {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isScenarioSummary);
}

function isStepResult(value: unknown): value is StepResult {
  if (!isRecord(value)
    || !isString(value.id)
    || !isString(value.type)
    || (value.status !== "passed" && value.status !== "failed")
    || !isString(value.message)) return false;

  return (value.transactionHash === undefined || isString(value.transactionHash))
    && (value.ledger === undefined || isNonNegativeInteger(value.ledger))
    && (value.stellarTransactionCode === undefined || isString(value.stellarTransactionCode))
    && (value.stellarOperationCodes === undefined
      || (Array.isArray(value.stellarOperationCodes) && value.stellarOperationCodes.every(isString)));
}

function isAssertionResult(value: unknown): value is AssertionResult {
  return isRecord(value)
    && isString(value.type)
    && (value.status === "passed" || value.status === "failed")
    && "expected" in value
    && "actual" in value
    && isString(value.message);
}

function isRunError(value: unknown): value is NonNullable<RunReport["error"]> {
  if (!isRecord(value)
    || !isString(value.code)
    || !isString(value.message)
    || !["stellar", "network", "timeout", "capacity", "validation", "internal"].includes(String(value.category))
    || typeof value.retryable !== "boolean") return false;

  return (value.failedStepId === undefined || isString(value.failedStepId))
    && (value.stellarTransactionCode === undefined || isString(value.stellarTransactionCode))
    && (value.stellarOperationCodes === undefined
      || (Array.isArray(value.stellarOperationCodes) && value.stellarOperationCodes.every(isString)));
}

export function isRunReport(value: unknown): value is RunReport {
  if (!isRecord(value)
    || !isString(value.id)
    || !isString(value.scenarioId)
    || !isNonNegativeInteger(value.scenarioVersion)
    || value.scenarioVersion < 1
    || value.scenarioSchemaVersion !== 1
    || !isString(value.scenarioContentHash)
    || value.network !== "testnet"
    || !["requested", "validating", "running", "passed", "failed"].includes(String(value.status))
    || !isString(value.createdAt)
    || (value.completedAt !== undefined && !isString(value.completedAt))
    || !Array.isArray(value.steps)
    || !value.steps.every(isStepResult)
    || !Array.isArray(value.assertions)
    || !value.assertions.every(isAssertionResult)
    || !isRecord(value.summary)
    || !isNonNegativeInteger(value.summary.stepsPassed)
    || !isNonNegativeInteger(value.summary.stepsFailed)
    || !isNonNegativeInteger(value.summary.assertionsPassed)
    || !isNonNegativeInteger(value.summary.assertionsFailed)) return false;

  return value.error === undefined || isRunError(value.error);
}

export const MAX_REPORT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export function parseReportJson(jsonText: string, maxBytes = MAX_REPORT_FILE_BYTES): RunReport {
  if (typeof jsonText !== "string") {
    throw new Error("Invalid report input: expected text content.");
  }
  const byteLength = new TextEncoder().encode(jsonText).length;
  if (byteLength > maxBytes) {
    throw new Error(`File is too large (${(byteLength / (1024 * 1024)).toFixed(1)}MB). Maximum allowed size is ${(maxBytes / (1024 * 1024)).toFixed(0)}MB.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Invalid file format: file must be a valid JSON document.");
  }
  if (!isRunReport(parsed)) {
    throw new Error("Invalid report schema: the file is missing required report fields or contains invalid values.");
  }
  return parsed;
}

export const ERROR_CATEGORY_LABELS: Record<NonNullable<RunReport["error"]>["category"], string> = {
  stellar: "Stellar network failure",
  network: "Network connectivity issue",
  timeout: "Execution timed out",
  capacity: "Rate limit / capacity exceeded",
  validation: "Scenario validation error",
  internal: "Internal system error",
};

export function getRetryabilityLabel(retryable: boolean): string {
  return retryable ? "Retryable failure" : "Non-retryable failure";
}

export function sanitizeErrorMessage(message: string, category: string): string {
  if (category === "internal") {
    const stackIdx = message.search(/\r?\n\s+at\s/);
    if (stackIdx !== -1) {
      return message.substring(0, stackIdx).trim();
    }
    if (message.startsWith("{") && message.endsWith("}")) {
      return "An unexpected internal error occurred.";
    }
  }
  return message;
}

export interface StepComparison {
  id: string;
  type: string;
  statusA?: "passed" | "failed";
  statusB?: "passed" | "failed";
  statusChange: "unchanged" | "added" | "removed" | "changed";
}

export interface AssertionComparison {
  key: string;
  type: string;
  statusA?: "passed" | "failed";
  statusB?: "passed" | "failed";
  statusChange: "unchanged" | "added" | "removed" | "changed";
  evidenceChanged?: boolean;
}

export interface ReportComparison {
  scenariosMatch: boolean;
  scenarioIdMatch: boolean;
  versionMatch: boolean;
  contentHashMatch: boolean;
  statusA: RunStatus;
  statusB: RunStatus;
  statusChanged: boolean;
  durationMsA: number | null;
  durationMsB: number | null;
  durationDiffMs: number | null;
  steps: StepComparison[];
  assertions: AssertionComparison[];
  summary: {
    stepsAdded: number;
    stepsRemoved: number;
    stepsChanged: number;
    stepsUnchanged: number;
    assertionsAdded: number;
    assertionsRemoved: number;
    assertionsChanged: number;
    assertionsUnchanged: number;
  };
}

function parseDurationMs(startIso?: string, endIso?: string): number | null {
  if (!startIso || !endIso) return null;
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

export function compareReports(a: RunReport, b: RunReport): ReportComparison {
  const scenarioIdMatch = a.scenarioId === b.scenarioId;
  const versionMatch = a.scenarioVersion === b.scenarioVersion;
  const contentHashMatch = a.scenarioContentHash === b.scenarioContentHash;
  const scenariosMatch = scenarioIdMatch && versionMatch && contentHashMatch;

  const statusA = a.status;
  const statusB = b.status;
  const statusChanged = statusA !== statusB;

  const durationMsA = parseDurationMs(a.createdAt, a.completedAt);
  const durationMsB = parseDurationMs(b.createdAt, b.completedAt);
  const durationDiffMs = (durationMsA !== null && durationMsB !== null)
    ? durationMsB - durationMsA
    : null;

  // Step comparison
  const mapA = new Map<string, StepResult>();
  for (const step of a.steps) {
    mapA.set(step.id, step);
  }
  const mapB = new Map<string, StepResult>();
  for (const step of b.steps) {
    mapB.set(step.id, step);
  }

  const allStepIds = new Set<string>([
    ...a.steps.map((s) => s.id),
    ...b.steps.map((s) => s.id),
  ]);

  const stepComparisons: StepComparison[] = [];
  let stepsAdded = 0;
  let stepsRemoved = 0;
  let stepsChanged = 0;
  let stepsUnchanged = 0;

  for (const id of allStepIds) {
    const stepA = mapA.get(id);
    const stepB = mapB.get(id);

    if (stepA && stepB) {
      const type = stepB.type || stepA.type;
      const change = stepA.status === stepB.status ? "unchanged" : "changed";
      if (change === "unchanged") stepsUnchanged++;
      else stepsChanged++;
      stepComparisons.push({
        id,
        type,
        statusA: stepA.status,
        statusB: stepB.status,
        statusChange: change,
      });
    } else if (stepA && !stepB) {
      stepsRemoved++;
      stepComparisons.push({
        id,
        type: stepA.type,
        statusA: stepA.status,
        statusChange: "removed",
      });
    } else if (!stepA && stepB) {
      stepsAdded++;
      stepComparisons.push({
        id,
        type: stepB.type,
        statusB: stepB.status,
        statusChange: "added",
      });
    }
  }

  // Assertion comparison keyed by subject reference when present, falling back
  // to stable occurrence keys (`${type}#${occurrence}`). The type is stored
  // alongside the key so assertion types containing "#" cannot corrupt it.
  function buildAssertionKeyMap(assertions: AssertionResult[]) {
    const keyMap = new Map<string, { type: string; assertion: AssertionResult }>();
    const refMap = new Map<string, AssertionResult[]>();
    const counts = new Map<string, number>();

    for (const assertion of assertions) {
      const count = counts.get(assertion.type) ?? 0;
      counts.set(assertion.type, count + 1);
      const key = assertion.subjectRef ?? `${assertion.type}#${count}`;
      keyMap.set(key, { type: assertion.type, assertion });
    }

    return keyMap;
  }

  const assertMapA = buildAssertionKeyMap(a.assertions);
  const assertMapB = buildAssertionKeyMap(b.assertions);

  const assertionComparisons: AssertionComparison[] = [];
  let assertionsAdded = 0;
  let assertionsRemoved = 0;
  let assertionsChanged = 0;
  let assertionsUnchanged = 0;

  const allAssertKeys = new Set<string>([
    ...assertMapA.keys(),
    ...assertMapB.keys(),
  ]);

  for (const key of allAssertKeys) {
    const entryA = assertMapA.get(key);
    const entryB = assertMapB.get(key);
    const assertA = entryA?.assertion;
    const assertB = entryB?.assertion;
    const type = (entryB ?? entryA)!.type;

    if (assertA && assertB) {
      const statusChange = assertA.status === assertB.status ? "unchanged" : "changed";
      const evidenceChanged =
        canonicalJson(assertA.expected) !== canonicalJson(assertB.expected)
        || canonicalJson(assertA.actual) !== canonicalJson(assertB.actual);

      if (statusChange === "unchanged" && !evidenceChanged) {
        assertionsUnchanged++;
      } else {
        assertionsChanged++;
      }

      assertionComparisons.push({
        key,
        type,
        statusA: assertA.status,
        statusB: assertB.status,
        statusChange: statusChange === "unchanged" && evidenceChanged ? "changed" : statusChange,
        evidenceChanged: evidenceChanged && statusChange === "unchanged",
      });
    } else if (assertA && !assertB) {
      assertionsRemoved++;
      assertionComparisons.push({
        key,
        type,
        statusA: assertA.status,
        statusChange: "removed",
      });
    } else if (!assertA && assertB) {
      assertionsAdded++;
      assertionComparisons.push({
        key,
        type,
        statusB: assertB.status,
        statusChange: "added",
      });
    }
  }

  return {
    scenariosMatch,
    scenarioIdMatch,
    versionMatch,
    contentHashMatch,
    statusA,
    statusB,
    statusChanged,
    durationMsA,
    durationMsB,
    durationDiffMs,
    steps: stepComparisons,
    assertions: assertionComparisons,
    summary: {
      stepsAdded,
      stepsRemoved,
      stepsChanged,
      stepsUnchanged,
      assertionsAdded,
      assertionsRemoved,
      assertionsChanged,
      assertionsUnchanged,
    },
  };
}

/** Versioned comparison artifact format (issue #202). */
export interface ComparisonArtifact {
  /** Format version — bump when the shape changes. */
  comparisonFormatVersion: 1;
  exportedAt: string;
  reportA: {
    id: string;
    scenarioId: string;
    scenarioVersion: number;
    scenarioContentHash: string;
    network: string;
    status: RunStatus;
    createdAt: string;
    completedAt?: string;
  };
  reportB: {
    id: string;
    scenarioId: string;
    scenarioVersion: number;
    scenarioContentHash: string;
    network: string;
    status: RunStatus;
    createdAt: string;
    completedAt?: string;
  };
  comparison: ReportComparison;
}

/**
 * Build a versioned JSON artifact capturing all comparison data (issue #202).
 * The returned value is deterministic: same two reports always produce the
 * same artifact (modulo `exportedAt`), so callers can compare artifacts for
 * test purposes by stripping that field.
 */
export function buildComparisonArtifact(
  reportA: RunReport,
  reportB: RunReport,
  comparison: ReportComparison,
  now: () => string = () => new Date().toISOString(),
): ComparisonArtifact {
  return {
    comparisonFormatVersion: 1,
    exportedAt: now(),
    reportA: {
      id: reportA.id,
      scenarioId: reportA.scenarioId,
      scenarioVersion: reportA.scenarioVersion,
      scenarioContentHash: reportA.scenarioContentHash,
      network: reportA.network,
      status: reportA.status,
      createdAt: reportA.createdAt,
      ...(reportA.completedAt !== undefined && { completedAt: reportA.completedAt }),
    },
    reportB: {
      id: reportB.id,
      scenarioId: reportB.scenarioId,
      scenarioVersion: reportB.scenarioVersion,
      scenarioContentHash: reportB.scenarioContentHash,
      network: reportB.network,
      status: reportB.status,
      createdAt: reportB.createdAt,
      ...(reportB.completedAt !== undefined && { completedAt: reportB.completedAt }),
    },
    comparison,
  };
}

export interface ScenarioDetail {
  id: string;
  version: number;
  name: string;
  description: string;
  contentHash: string;
  network: "testnet";
  schemaVersion: number;
  accounts: { id: string; generate: true; fund: boolean }[];
  assets: ({ id: string; type: "native" } | { id: string; type: "issued"; code: string; issuer: string })[];
  steps: { id: string; type: string; [key: string]: unknown }[];
  assertions: { type: string; [key: string]: unknown }[];
}

export interface AuthorableScenarioDefinition {
  schemaVersion: 1;
  id: string;
  version: number;
  name: string;
  description: string;
  network: "testnet";
  accounts: ScenarioDetail["accounts"];
  assets: ScenarioDetail["assets"];
  steps: ScenarioDetail["steps"];
  assertions: ScenarioDetail["assertions"];
}

export function createAuthorableScenario(detail: ScenarioDetail): AuthorableScenarioDefinition {
  if (detail.network !== "testnet" || detail.schemaVersion !== 1) {
    throw new Error("Only Testnet schema version 1 scenarios can be exported.");
  }
  return {
    schemaVersion: 1,
    id: detail.id,
    version: detail.version,
    name: detail.name,
    description: detail.description,
    network: "testnet",
    accounts: detail.accounts,
    assets: detail.assets,
    steps: detail.steps,
    assertions: detail.assertions,
  };
}

export function getScenarioJsonFilename(id: string, version: number): string {
  if (!/^[a-z0-9-]+$/.test(id) || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("A valid scenario ID and version are required for the export filename.");
  }
  return `${id}-v${version}.json`;
}

export const MAX_BULK_EXPORT_SCENARIOS = 20;

export interface ScenarioBundle {
  format: "esure-scenario-bundle";
  formatVersion: 1;
  network: "testnet";
  scenarios: {
    id: string;
    version: number;
    contentHash: string;
    definition: {
      schemaVersion: number;
      name: string;
      description: string;
      network: "testnet";
      accounts: ScenarioDetail["accounts"];
      assets: ScenarioDetail["assets"];
      steps: ScenarioDetail["steps"];
      assertions: ScenarioDetail["assertions"];
    };
  }[];
}

export function createScenarioBundle(scenarios: ScenarioDetail[]): ScenarioBundle {
  if (scenarios.length === 0 || scenarios.length > MAX_BULK_EXPORT_SCENARIOS) {
    throw new Error(`Select between 1 and ${MAX_BULK_EXPORT_SCENARIOS} scenarios to export.`);
  }
  if (new Set(scenarios.map((scenario) => scenario.id)).size !== scenarios.length) {
    throw new Error("A scenario can only be included once in an export.");
  }

  return {
    format: "esure-scenario-bundle",
    formatVersion: 1,
    network: "testnet",
    scenarios: [...scenarios]
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version)
      .map((scenario) => ({
        id: scenario.id,
        version: scenario.version,
        contentHash: scenario.contentHash,
        definition: {
          schemaVersion: scenario.schemaVersion,
          name: scenario.name,
          description: scenario.description,
          network: scenario.network,
          accounts: scenario.accounts,
          assets: scenario.assets,
          steps: scenario.steps,
          assertions: scenario.assertions,
        },
      })),
  };
}

function isScenarioDetail(value: unknown): value is ScenarioDetail {
  return isRecord(value)
    && isString(value.id)
    && isNonNegativeInteger(value.version)
    && value.version > 0
    && isString(value.name)
    && isString(value.description)
    && isString(value.contentHash)
    && value.network === "testnet"
    && isNonNegativeInteger(value.schemaVersion)
    && value.schemaVersion > 0
    && Array.isArray(value.accounts)
    && value.accounts.every((account) => isRecord(account)
      && isString(account.id)
      && account.generate === true
      && typeof account.fund === "boolean")
    && Array.isArray(value.assets)
    && value.assets.every((asset) => isRecord(asset)
      && isString(asset.id)
      && (asset.type === "native"
        || (asset.type === "issued" && isString(asset.code) && isString(asset.issuer))))
    && Array.isArray(value.steps)
    && value.steps.every((step) => isRecord(step) && isString(step.id) && isString(step.type))
    && Array.isArray(value.assertions)
    && value.assertions.every((assertion) => isRecord(assertion) && isString(assertion.type));
}

export function getScenario(scenarioId: string, signal?: AbortSignal): Promise<ScenarioDetail> {
  return request(`/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}`, { signal }, isScenarioDetail);
}

export function getScenarioVersions(scenarioId: string, limit: number, cursor: number | undefined, signal?: AbortSignal): Promise<ScenarioVersionHistory> {
  const url = `/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}/versions?limit=${limit}${cursor !== undefined ? `&cursor=${cursor}` : ""}`;
  return request(url, { signal }, (data): data is ScenarioVersionHistory => {
    if (!isRecord(data)) return false;
    if (!Array.isArray(data.items)) return false;
    return data.nextCursor === undefined || typeof data.nextCursor === "number";
  });
}

export function getScenarioVersion(scenarioId: string, version: number, signal?: AbortSignal): Promise<ScenarioDetail> {
  const url = `/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}/versions/${encodeURIComponent(String(version))}`;
  return request(url, { signal }, isScenarioDetail);
}

export async function downloadScenarioDefinition(scenarioId: string, version: number, signal?: AbortSignal): Promise<string> {
  const url = `/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}/versions/${encodeURIComponent(String(version))}/export?format=json`;
  const response = await fetch(url, { signal, headers: { accept: "application/json" } });
  if (!response.ok) {
    throw new ApiError("Failed to download scenario definition.", "DOWNLOAD_FAILED", response.status);
  }
  return response.text();
}

export function parseRetryAfter(value: string | null, maxSeconds = 60): number | null {
  if (!value) return null;
  const numeric = Number(value.trim());
  if (!Number.isNaN(numeric) && numeric >= 0) return Math.min(numeric, maxSeconds);
  const httpDate = Date.parse(value);
  if (!Number.isNaN(httpDate)) {
    const seconds = Math.ceil((httpDate - Date.now()) / 1000);
    return Math.min(Math.max(seconds, 0), maxSeconds);
  }
  return null;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return "{" + keys.map((k) => `"${k}":${canonicalJson((value as Record<string, unknown>)[k])}`).join(",") + "}";
}

export class RateLimitError extends ApiError {
  readonly retryAfterSeconds: number | null;
  constructor(message: string, status: number, retryAfterSeconds: number | null) {
    super(message, "RATE_LIMITED", status);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
