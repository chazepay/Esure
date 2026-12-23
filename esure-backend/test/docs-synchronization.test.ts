import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  interpretOperationCode,
  interpretTransactionCode,
  listOperationResultCodes,
  listTransactionResultCodes,
} from "../src/stellar-error-interpreter.js";

/**
 * Docs synchronization regressions.
 *
 * Keeps the published documentation tables synchronized with the backend
 * sources they are derived from:
 *   - esure-docs/API.md Stellar result code reference and error code tables
 *     vs src/stellar-error-interpreter.ts and src/errors.ts / src/app.ts codes
 *   - esure-docs/CI_INTEGRATION.md idempotency guide vs the documented store
 *     behaviour (replay, conflict, capacity, process-local scope)
 *   - esure-docs/README.md troubleshooting guide vs the documented HTTP
 *     envelope statuses and error codes
 *   - esure-docs/CONFIGURATION.md vs src/config.ts defaults and bounds
 */
const repoRoot = resolve(import.meta.dirname, "../..");
const read = (path: string): string => readFileSync(resolve(repoRoot, path), "utf8");

interface CodeRow {
  code: string;
  summary: string;
  retryable: boolean;
  action: string;
}

function parseResultCodeRows(markdown: string): CodeRow[] {
  const rows: CodeRow[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\|\s*`((?:tx|op)_[a-z_]+)`\s*\|([^|]+)\|\s*(Yes|No)\s*\|([^|]*)\|?\s*$/.exec(line);
    if (!match) continue;
    const code = match[1];
    const summary = match[2];
    const retryable = match[3];
    const action = match[4];
    if (code === undefined || summary === undefined || retryable === undefined || action === undefined) continue;
    rows.push({ code, summary: summary.trim(), retryable: retryable === "Yes", action: action.replace(/\|$/, "").trim() });
  }
  return rows;
}

interface ConfigRow {
  variable: string;
  packageName: string;
  defaultValue: string;
  range: string;
  secret: string;
}

function parseConfigRows(markdown: string): Map<string, ConfigRow> {
  const rows = new Map<string, ConfigRow>();
  for (const line of markdown.split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    const variable = /^`([A-Z][A-Z0-9_]+)`$/.exec(cells[1] ?? "");
    const name = variable?.[1];
    if (!name) continue;
    rows.set(name, {
      variable: name,
      packageName: cells[2] ?? "",
      defaultValue: cells[3] ?? "",
      range: cells[4] ?? "",
      secret: cells[5] ?? "",
    });
  }
  return rows;
}

function dotenvBlocks(markdown: string): string {
  return [...markdown.matchAll(/```dotenv\r?\n([\s\S]*?)```/g)].map((match) => match[1] ?? "").join("\n");
}

describe("docs synchronization", () => {
  const apiDoc = read("esure-docs/API.md");
  const ciDoc = read("esure-docs/CI_INTEGRATION.md");
  const docsReadme = read("esure-docs/README.md");
  const configDoc = read("esure-docs/CONFIGURATION.md");
  const rootReadme = read("README.md");

  const transactionCodes = listTransactionResultCodes();
  const operationCodes = listOperationResultCodes();
  const resultCodeRows = parseResultCodeRows(apiDoc);

  it("publishes every interpreter transaction code with matching summary and retryability", () => {
    const rowsByCode = new Map(resultCodeRows.filter((row) => row.code.startsWith("tx_")).map((row) => [row.code, row]));
    expect([...rowsByCode.keys()].sort()).toEqual([...transactionCodes].sort());
    for (const code of transactionCodes) {
      const interpretation = interpretTransactionCode(code);
      const row = rowsByCode.get(code);
      expect(row, code).toBeDefined();
      expect(row?.summary, code).toBe(interpretation.summary);
      expect(row?.retryable, code).toBe(interpretation.retryable);
      expect(row?.action.length, code).toBeGreaterThan(0);
    }
  });

  it("publishes every interpreter operation code with matching summary and retryability", () => {
    const rowsByCode = new Map(resultCodeRows.filter((row) => row.code.startsWith("op_")).map((row) => [row.code, row]));
    expect([...rowsByCode.keys()].sort()).toEqual([...operationCodes].sort());
    for (const code of operationCodes) {
      const interpretation = interpretOperationCode(code);
      const row = rowsByCode.get(code);
      expect(row, code).toBeDefined();
      expect(row?.summary, code).toBe(interpretation.summary);
      expect(row?.retryable, code).toBe(interpretation.retryable);
      expect(row?.action.length, code).toBeGreaterThan(0);
    }
  });

  it("keeps the result code reference scoped to codes the interpreter recognises", () => {
    const documented = resultCodeRows.map((row) => row.code).sort();
    const recognised = [...transactionCodes, ...operationCodes].sort();
    expect(documented).toEqual(recognised);
    expect(apiDoc).toContain("## Stellar result code reference");
    expect(apiDoc).toContain("derived directly from `esure-backend/src/stellar-error-interpreter.ts`");
  });

  it("documents the complete HTTP envelope and run error code sets", () => {
    expect(apiDoc).toContain("## Error codes");
    expect(apiDoc).toContain("### HTTP envelope codes");
    expect(apiDoc).toContain("### Run error codes");
    expect(apiDoc).not.toContain("## Initial error codes");

    const httpCodes = [
      "INVALID_REQUEST",
      "INVALID_SCENARIO",
      "UNSUPPORTED_MEDIA_TYPE",
      "SCENARIO_NOT_FOUND",
      "SCENARIO_VERSION_NOT_FOUND",
      "RUN_NOT_FOUND",
      "SCENARIO_VERSION_MISMATCH",
      "IDEMPOTENCY_CONFLICT",
      "RUN_NOT_COMPLETE",
      "RATE_LIMITED",
      "IDEMPOTENCY_CAPACITY",
      "PERSISTENCE_REQUIRED",
      "DATABASE_UNAVAILABLE",
      "CATALOGUE_INTEGRITY_ERROR",
      "INTERNAL_ERROR",
    ];
    for (const code of httpCodes) expect(apiDoc).toContain(`\`${code}\``);

    const runCodes = [
      "NETWORK_UNAVAILABLE",
      "FRIENDBOT_UNAVAILABLE",
      "HORIZON_UNAVAILABLE",
      "STELLAR_TRANSACTION_FAILED",
      "ASSERTION_FAILED",
      "RUNNER_AT_CAPACITY",
      "SERVER_DRAINING",
      "STEP_TIMEOUT",
      "RUN_TIMEOUT",
      "OPTIMISTIC_CONCURRENCY_CONFLICT",
      "SERVER_SHUTDOWN",
      "ORPHANED_RUN",
    ];
    for (const code of runCodes) expect(apiDoc).toContain(`\`${code}\``);

    // The stale pre-split run failure code must not be presented as current.
    expect(apiDoc).not.toMatch(/"code": "TRANSACTION_FAILED"/);
  });

  it("explains idempotency replay, conflict, expiry, and process-local scope in the CI guide", () => {
    expect(ciDoc).toContain("## Idempotency, Replay, and Expiry");
    expect(ciDoc).toContain("### Replay");
    expect(ciDoc).toContain("### Conflict");
    expect(ciDoc).toContain("IDEMPOTENCY_CONFLICT");
    expect(ciDoc).toContain("### Expiry and capacity");
    expect(ciDoc).toContain("IDEMPOTENCY_CAPACITY");
    expect(ciDoc).toContain("24 hours");
    expect(ciDoc).toContain("1 000 entries");
    expect(ciDoc).toContain("### Process-local scope");
    expect(ciDoc).toContain("### Interaction with run-report expiry");
    expect(ciDoc).toContain("RUN_RETENTION_MS");
  });

  it("ships a safe retry example that reuses a stable idempotency key", () => {
    expect(ciDoc).toContain("### Safe retry with a stable key");
    const section = ciDoc.slice(ciDoc.indexOf("### Safe retry with a stable key"));
    expect(section).toContain('-H "Idempotency-Key: ${IDEMPOTENCY_KEY}"');
    expect(section).toContain("-X POST");
    expect(section).toContain('case "$HTTP_STATUS"');
    expect(section).toContain("202");
    expect(section).toContain("409");
    expect(section).toContain("503");
    expect(section).toMatch(/Testnet/i);
    expect(section).not.toMatch(/Mainnet credentials are required|submit your secret/i);
  });

  it("maps common HTTP symptoms to safe diagnostics in the docs README", () => {
    expect(docsReadme).toContain("## Troubleshooting");
    expect(docsReadme).toContain("### HTTP 400");
    expect(docsReadme).toContain("### HTTP 409");
    expect(docsReadme).toContain("### HTTP 429");
    expect(docsReadme).toContain("### HTTP 503");
    expect(docsReadme).toContain("### Slow or unresponsive Testnet");
    expect(docsReadme).toContain("### Expired run reports");
    for (const token of [
      "INVALID_REQUEST",
      "INVALID_SCENARIO",
      "IDEMPOTENCY_CONFLICT",
      "SCENARIO_VERSION_MISMATCH",
      "RUN_NOT_COMPLETE",
      "RATE_LIMITED",
      "IDEMPOTENCY_CAPACITY",
      "FRIENDBOT_UNAVAILABLE",
      "RUN_RETENTION_MS",
      "Retry-After",
      "Friendbot",
      "/health",
    ]) {
      expect(docsReadme, token).toContain(token);
    }
    // Diagnostics must link onward rather than duplicating the references.
    expect(docsReadme).toContain("(./API.md#error-codes)");
    expect(docsReadme).toContain("(./CI_INTEGRATION.md)");
    // Guidance must never ask for secret material.
    expect(docsReadme).not.toMatch(/share your secret|paste your seed|send us your seed/i);
  });

  it("links the environment variable reference from the docs and root READMEs", () => {
    expect(docsReadme).toContain("[Environment variable reference](./CONFIGURATION.md)");
    expect(rootReadme).toContain("[environment variable reference](esure-docs/CONFIGURATION.md)");
  });

  it("documents every configuration variable with the defaults and ranges enforced by loadConfig", () => {
    const config = loadConfig({});
    const rows = parseConfigRows(configDoc);

    const expectedDefaults: Record<string, string> = {
      HOST: "127.0.0.1",
      PORT: "3001",
      LOG_LEVEL: "info",
      STELLAR_HORIZON_URL: config.horizonUrl,
      STELLAR_FRIENDBOT_URL: config.friendbotUrl,
      RUN_TIMEOUT_MS: String(config.runTimeoutMs),
      STEP_TIMEOUT_MS: String(config.stepTimeoutMs),
      SHUTDOWN_TIMEOUT_MS: String(config.shutdownTimeoutMs),
      MAX_CONCURRENT_RUNS: String(config.maxConcurrentRuns),
      MAX_CONCURRENT_FRIENDBOT_REQUESTS: String(config.maxConcurrentFriendbotRequests),
      MAX_STORED_RUNS: String(config.maxStoredRuns),
      RUN_RETENTION_MS: String(config.runRetentionMs),
      RATE_LIMIT_MAX: String(config.rateLimitMax),
      RUN_RATE_LIMIT_MAX: String(config.runRateLimitMax),
      RATE_LIMIT_WINDOW_MS: String(config.rateLimitWindowMs),
      BODY_LIMIT_BYTES: String(config.bodyLimitBytes),
      METRICS_ENABLED: String(config.metricsEnabled),
      PERSISTENCE_MODE: config.persistenceMode,
      RUN_PERSISTENCE_ENABLED: String(config.runPersistenceEnabled),
      DATABASE_POOL_MAX: String(config.databasePoolMax),
      DATABASE_CONNECTION_TIMEOUT_MS: String(config.databaseConnectionTimeoutMs),
      DATABASE_QUERY_TIMEOUT_MS: String(config.databaseQueryTimeoutMs),
      DATABASE_IDLE_TIMEOUT_MS: String(config.databaseIdleTimeoutMs),
      IDEMPOTENCY_MAX_ENTRIES: String(config.idempotencyMaxEntries),
      IDEMPOTENCY_RETENTION_MS: String(config.idempotencyRetentionMs),
      ESURE_BACKEND_URL: "http://127.0.0.1:3001",
    };

    for (const [variable, expectedDefault] of Object.entries(expectedDefaults)) {
      const row = rows.get(variable);
      expect(row, variable).toBeDefined();
      expect(row?.defaultValue, variable).toBe(`\`${expectedDefault}\``);
    }

    // Undocumented secrets must still have a row, marked as never committed.
    for (const secret of ["DATABASE_URL", "DATABASE_MIGRATION_URL"]) {
      const row = rows.get(secret);
      expect(row, secret).toBeDefined();
      expect(row?.secret, secret).toMatch(/never commit/i);
    }

    // Optional variables without defaults still appear in the reference.
    for (const optional of ["SCENARIO_DIRECTORY", "DATABASE_URL", "DATABASE_MIGRATION_URL"]) {
      expect(rows.has(optional), optional).toBe(true);
    }

    expect(rows.size).toBeGreaterThanOrEqual(Object.keys(expectedDefaults).length + 3);
  });

  it("publishes the integer bounds loadConfig enforces for every bounded setting", () => {
    const rows = parseConfigRows(configDoc);
    const dash = "\u2013";
    const expectedRanges: Record<string, string> = {
      PORT: `1${dash}65535`,
      RUN_TIMEOUT_MS: `1000${dash}600000`,
      STEP_TIMEOUT_MS: `500${dash}120000`,
      SHUTDOWN_TIMEOUT_MS: `1000${dash}120000`,
      MAX_CONCURRENT_RUNS: `1${dash}20`,
      MAX_CONCURRENT_FRIENDBOT_REQUESTS: `1${dash}50`,
      MAX_STORED_RUNS: `10${dash}10000`,
      RUN_RETENTION_MS: `60000${dash}86400000`,
      RATE_LIMIT_MAX: `1${dash}10000`,
      RUN_RATE_LIMIT_MAX: `1${dash}1000`,
      RATE_LIMIT_WINDOW_MS: `1000${dash}3600000`,
      BODY_LIMIT_BYTES: `1024${dash}1048576`,
      DATABASE_POOL_MAX: `1${dash}20`,
      DATABASE_CONNECTION_TIMEOUT_MS: `500${dash}30000`,
      DATABASE_QUERY_TIMEOUT_MS: `100${dash}30000`,
      DATABASE_IDLE_TIMEOUT_MS: `1000${dash}60000`,
      IDEMPOTENCY_MAX_ENTRIES: `1${dash}100000`,
      IDEMPOTENCY_RETENTION_MS: `60000${dash}604800000`,
    };
    for (const [variable, expectedRange] of Object.entries(expectedRanges)) {
      const row = rows.get(variable);
      expect(row, variable).toBeDefined();
      expect(row?.range, variable).toContain(expectedRange);
    }

    const logRow = rows.get("LOG_LEVEL");
    expect(logRow?.range).toContain("fatal");
    expect(logRow?.range).toContain("silent");
  });

  it("keeps the documented local .env example aligned with configuration defaults", () => {
    const block = dotenvBlocks(configDoc);
    expect(block).toContain("STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org");
    expect(block).toContain("STELLAR_FRIENDBOT_URL=https://friendbot.stellar.org");
    expect(block).toContain("ESURE_BACKEND_URL=http://127.0.0.1:3001");

    const config = loadConfig({});
    const expected: Record<string, string> = {
      HOST: "127.0.0.1",
      PORT: "3001",
      LOG_LEVEL: "info",
      RUN_TIMEOUT_MS: String(config.runTimeoutMs),
      STEP_TIMEOUT_MS: String(config.stepTimeoutMs),
      SHUTDOWN_TIMEOUT_MS: String(config.shutdownTimeoutMs),
      MAX_CONCURRENT_RUNS: String(config.maxConcurrentRuns),
      MAX_CONCURRENT_FRIENDBOT_REQUESTS: String(config.maxConcurrentFriendbotRequests),
      MAX_STORED_RUNS: String(config.maxStoredRuns),
      RUN_RETENTION_MS: String(config.runRetentionMs),
      RATE_LIMIT_MAX: String(config.rateLimitMax),
      RUN_RATE_LIMIT_MAX: String(config.runRateLimitMax),
      RATE_LIMIT_WINDOW_MS: String(config.rateLimitWindowMs),
      BODY_LIMIT_BYTES: String(config.bodyLimitBytes),
      METRICS_ENABLED: "false",
      PERSISTENCE_MODE: "disabled",
      RUN_PERSISTENCE_ENABLED: "false",
      DATABASE_POOL_MAX: String(config.databasePoolMax),
      DATABASE_CONNECTION_TIMEOUT_MS: String(config.databaseConnectionTimeoutMs),
      DATABASE_QUERY_TIMEOUT_MS: String(config.databaseQueryTimeoutMs),
      DATABASE_IDLE_TIMEOUT_MS: String(config.databaseIdleTimeoutMs),
    };
    for (const [variable, value] of Object.entries(expected)) {
      expect(block, variable).toContain(`${variable}=${value}`);
    }

    // Secrets stay commented out with placeholders in the committed example.
    expect(configDoc).toMatch(/# DATABASE_URL=postgresql:\/\/esure_application:CHANGE_ME/);
    expect(configDoc).toMatch(/# DATABASE_MIGRATION_URL=postgresql:\/\/esure_migrations:CHANGE_ME/);
  });
});
