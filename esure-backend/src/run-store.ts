import { randomUUID } from "node:crypto";
import type { RunReport } from "./domain.js";
import { OptimisticConcurrencyError, RunCapacityError } from "./errors.js";
import type { PoolClient, QueryResultRow } from "pg";
import type { Database } from "./database.js";

export interface RunStore {
  create(run: RunReport): void | Promise<void>;
  get(id: string): RunReport | undefined | Promise<RunReport | undefined>;
  getVersioned(id: string): VersionedRun | undefined | Promise<VersionedRun | undefined>;
  /**
   * Update a run only if the caller's observed revision is still current.
   */
  update(id: string, update: Partial<RunReport>, expectedVersion: number): RunReport | Promise<RunReport>;
}

export interface VersionedRun {
  report: RunReport;
  revision: number;
}

export class InMemoryRunStore implements RunStore {
  readonly #runs = new Map<string, RunReport>();
  readonly #versions = new Map<string, number>();

  constructor(
    private readonly maxEntries = 500,
    private readonly retentionMs = 3_600_000,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    this.removeExpired();
    return this.#runs.size;
  }

  create(run: RunReport): void {
    this.removeExpired();
    while (this.#runs.size >= this.maxEntries) {
      const terminal = [...this.#runs.entries()].find(([, candidate]) => isTerminal(candidate));
      if (!terminal) throw new RunCapacityError("The run store is full with active runs. Try again later.");
      this.#runs.delete(terminal[0]);
      this.#versions.delete(terminal[0]);
    }
    this.#runs.set(run.id, structuredClone(run));
    this.#versions.set(run.id, 0);
  }

  get(id: string): RunReport | undefined {
    return this.getVersioned(id)?.report;
  }

  getVersioned(id: string): VersionedRun | undefined {
    this.removeExpired();
    const run = this.#runs.get(id);
    return run ? { report: structuredClone(run), revision: this.#versions.get(id) ?? 0 } : undefined;
  }

  update(id: string, update: Partial<RunReport>, expectedVersion: number): RunReport {
    this.removeExpired();
    const current = this.#runs.get(id);
    if (!current) throw new Error(`Run ${id} does not exist`);
    if (this.#versions.get(id) !== expectedVersion) throw new OptimisticConcurrencyError(id);
    const updated = { ...current, ...structuredClone(update) };
    this.#runs.set(id, updated);
    this.#versions.set(id, expectedVersion + 1);
    return structuredClone(updated);
  }

  markOrphaned({ ageThresholdMs, activeRunIds = new Set(), dryRun = false }: { ageThresholdMs: number; activeRunIds?: ReadonlySet<string>; dryRun?: boolean } = { ageThresholdMs: 0 }): number {
    const cutoff = this.now() - ageThresholdMs;
    let count = 0;
    for (const [id, run] of this.#runs) {
      if (isTerminal(run)) continue;
      if (activeRunIds.has(run.id)) continue;
      if (Date.parse(run.createdAt) > cutoff) continue;
      if (!dryRun) {
        run.status = "failed";
        run.completedAt = new Date(this.now()).toISOString();
        run.error = { code: "SERVER_SHUTDOWN", message: "Run marked failed by orphan cleanup.", category: "internal", retryable: false };
        this.#versions.set(id, (this.#versions.get(id) ?? 0) + 1);
      }
      count++;
    }
    return count;
  }

  private removeExpired(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, run] of this.#runs) {
      const terminalAt = run.completedAt ? Date.parse(run.completedAt) : Number.NaN;
      if (isTerminal(run) && Number.isFinite(terminalAt) && terminalAt <= cutoff) {
        this.#runs.delete(id);
        this.#versions.delete(id);
      }
    }
  }
}

interface PersistedRunRow extends QueryResultRow {
  run_id: string;
  scenario_id: string;
  scenario_version: number;
  scenario_schema_version: 1;
  scenario_content_hash: string;
  network: "testnet";
  status: RunReport["status"];
  version: number;
  created_at: Date | string;
  completed_at: Date | string | null;
  steps: RunReport["steps"];
  assertions: RunReport["assertions"];
  summary: RunReport["summary"];
  error: RunReport["error"] | null;
}

export class PostgresRunStore implements RunStore {
  constructor(
    private readonly database: Database,
    private readonly retentionMs = 3_600_000,
  ) {}

  async create(run: RunReport): Promise<void> {
    const safeRun = sanitizeRunReport(run);
    await this.database.query(
      `INSERT INTO runs (
        id, run_id, scenario_id, scenario_version, scenario_schema_version,
        scenario_content_hash, scenario_version_id, network, status, created_at,
        completed_at, duration_ms, steps, assertions, summary, error
      ) VALUES ($1, $1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb)`,
      runValues(safeRun),
    );
  }

  async get(id: string): Promise<RunReport | undefined> {
    return (await this.getVersioned(id))?.report;
  }

  async getVersioned(id: string): Promise<VersionedRun | undefined> {
    const result = await this.database.query<PersistedRunRow>(
      `SELECT run_id, scenario_id, scenario_version, scenario_schema_version,
        scenario_content_hash, network, status, version, created_at, completed_at,
        steps, assertions, summary, error
      FROM runs
      WHERE run_id = $1
        AND scenario_id IS NOT NULL
        AND (completed_at IS NULL OR completed_at > clock_timestamp() - ($2 * interval '1 millisecond'))`,
      [id, this.retentionMs],
    );
    const row = result.rows[0];
    return row ? { report: reportFromRow(row), revision: row.version } : undefined;
  }

  async update(id: string, update: Partial<RunReport>, expectedVersion: number): Promise<RunReport> {
    const current = await this.get(id);
    if (!current) throw new Error(`Run ${id} does not exist`);
    const updated = sanitizeRunReport({ ...current, ...structuredClone(update) });
    const result = await this.database.query(
      `UPDATE runs SET
        scenario_id = $3,
        scenario_version = $4,
        scenario_schema_version = $5,
        scenario_content_hash = $6,
        network = $7,
        status = $8,
        created_at = $9,
        completed_at = $10,
        duration_ms = $11,
        steps = $12::jsonb,
        assertions = $13::jsonb,
        summary = $14::jsonb,
        error = $15::jsonb,
        version = version + 1
      WHERE run_id = $1
        AND version = $2
        AND (completed_at IS NULL OR completed_at > clock_timestamp() - ($16 * interval '1 millisecond'))`,
      [id, expectedVersion, ...runValues(updated).slice(1), this.retentionMs],
    );
    if (result.rowCount !== 1) throw new OptimisticConcurrencyError(id);
    return structuredClone(updated);
  }

  /**
   * Physically deletes expired terminal runs in bounded batches (issue #160).
   *
   * Reads already hide reports past `retentionMs`; this operator-invoked method
   * removes the rows for real. Deletion goes through the database's audited
   * cleanup guard (`guard_run_cleanup`, migration 001): every batch runs in its
   * own transaction as the `esure_maintenance` role with transaction-local
   * `esure.cleanup_mode=on` and a fresh `esure.cleanup_id`, and writes a
   * `cleanup_audit` row per deleted run before the DELETE executes. The guard
   * additionally enforces a hard 30-day floor, so a run is deleted only when it
   * is terminal (`passed`/`failed`), beyond the configured retention cutoff,
   * AND older than that database-enforced floor; younger rows stay hidden by
   * reads until they age past it.
   *
   * Each batch commits atomically and the loop stops at the first failing
   * batch, so previously committed batches stay deleted and a partial failure
   * never loses auditability — rerunning the prune is idempotent and simply
   * finds fewer (or no) eligible rows. `dryRun` reports the eligible count
   * without deleting anything.
   */
  async pruneExpired(batchSize = 100, options: { dryRun?: boolean } = {}): Promise<number> {
    const limit = Math.max(1, Math.trunc(batchSize));
    if (options.dryRun) {
      const result = await this.database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM runs WHERE ${expiredRunPredicate}`,
        [this.retentionMs],
      );
      return Number(result.rows[0]?.count ?? 0);
    }

    let totalDeleted = 0;
    for (;;) {
      const deleted = await this.database.transaction(async (client) => {
        await client.query("SET LOCAL ROLE esure_maintenance");
        await client.query("SET LOCAL esure.cleanup_mode = 'on'");
        const cleanupId = randomUUID();
        await client.query("SELECT set_config('esure.cleanup_id', $1, true)", [cleanupId]);
        const runIds = await selectExpiredRunIds(client, expiredRunPredicate, this.retentionMs, limit);
        if (runIds.length === 0) return 0;
        await client.query(
          `INSERT INTO cleanup_audit(cleanup_id, action, target_table, target_id, reason)
           SELECT $1, 'delete_run', 'runs', run_id, 'expired run retention prune'
           FROM unnest($2::uuid[]) AS targets(run_id)`,
          [cleanupId, runIds],
        );
        const result = await client.query("DELETE FROM runs WHERE run_id = ANY($1::uuid[])", [runIds]);
        return result.rowCount ?? 0;
      });
      totalDeleted += deleted;
      if (deleted < limit) break;
    }
    return totalDeleted;
  }

  /**
   * Marks orphaned non-terminal runs as failed (issue #219).
   *
   * A run is "orphaned" when the process that started it has exited without
   * completing it — the row is still in a non-terminal status (`running`,
   * `requested`, etc.) and has no `completed_at`, but was created longer
   * ago than `ageThresholdMs`.
   *
   * Active runs (created recently) are always excluded so a slow-running
   * scenario is never incorrectly marked. Only runs older than the threshold
   * and still in a non-terminal status are eligible.
   *
   * The operation is idempotent: running it again on already-marked runs is a
   * no-op because those rows now have `status = 'failed'` and `completed_at`
   * set, so the WHERE clause no longer matches them.
   *
   * @param ageThresholdMs  Minimum age (ms) of the run's `created_at` before
   *                        it may be considered orphaned. Default: 1 hour.
   * @param options.dryRun  When true, returns the count of eligible runs
   *                        without modifying any rows.
   * @returns The number of runs marked (or eligible, in dry-run mode).
   */
  async markOrphaned(
    ageThresholdMs = 3_600_000,
    options: { dryRun?: boolean } = {},
  ): Promise<number> {
    const threshold = Math.max(0, Math.trunc(ageThresholdMs));

    // Orphan eligibility: non-terminal, no completion timestamp, older than
    // the age threshold.  Crucially, this never touches rows whose status is
    // already 'passed' or 'failed'.
    const orphanedWhere = `status NOT IN ('passed', 'failed')
      AND completed_at IS NULL
      AND created_at < clock_timestamp() - ($1 * interval '1 millisecond')`;

    if (options.dryRun) {
      const result = await this.database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM runs WHERE ${orphanedWhere}`,
        [threshold],
      );
      return Number(result.rows[0]?.count ?? 0);
    }

    const interruptionError = JSON.stringify({
      code: "ORPHANED_RUN",
      message: "Run was orphaned by a process exit and has been marked failed by the operator cleanup tool.",
      category: "infrastructure",
      retryable: false,
    });

    const result = await this.database.query<{ run_id: string }>(
      `UPDATE runs
          SET status       = 'failed',
              completed_at = clock_timestamp(),
              error        = $2::jsonb,
              version      = version + 1
        WHERE ${orphanedWhere}
        RETURNING run_id`,
      [threshold, interruptionError],
    );
    return result.rowCount ?? 0;
  }

}

/**
 * Eligibility predicate shared by the dry-run count and the batch selection:
 * terminal status, a known completion time, beyond the configured retention
 * cutoff, and past the `guard_run_cleanup` 30-day floor (migration 001), which
 * would otherwise reject the DELETE mid-transaction.
 */
const expiredRunPredicate = `status IN ('passed', 'failed')
      AND completed_at IS NOT NULL
      AND completed_at <= clock_timestamp() - ($1 * interval '1 millisecond')
      AND completed_at < clock_timestamp() - interval '30 days'`;

async function selectExpiredRunIds(client: PoolClient, predicate: string, retentionMs: number, limit: number): Promise<string[]> {
  const result = await client.query<{ run_id: string }>(
    `SELECT run_id FROM runs WHERE ${predicate} ORDER BY completed_at LIMIT $2`,
    [retentionMs, limit],
  );
  return result.rows.map((row) => row.run_id);
}

function runValues(run: RunReport): unknown[] {
  return [
    run.id,
    run.scenarioId,
    run.scenarioVersion,
    run.scenarioSchemaVersion,
    run.scenarioContentHash,
    run.network,
    run.status,
    run.createdAt,
    run.completedAt ?? null,
    run.completedAt ? Math.max(0, Date.parse(run.completedAt) - Date.parse(run.createdAt)) : null,
    JSON.stringify(run.steps),
    JSON.stringify(run.assertions),
    JSON.stringify(run.summary),
    JSON.stringify(run.error ?? null),
  ];
}

function reportFromRow(row: PersistedRunRow): RunReport {
  return sanitizeRunReport({
    id: row.run_id,
    scenarioId: row.scenario_id,
    scenarioVersion: row.scenario_version,
    scenarioSchemaVersion: row.scenario_schema_version,
    scenarioContentHash: row.scenario_content_hash,
    network: row.network,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.completed_at && { completedAt: new Date(row.completed_at).toISOString() }),
    steps: row.steps,
    assertions: row.assertions,
    summary: row.summary,
    ...(row.error && { error: row.error }),
  });
}

function sanitizeRunReport(run: RunReport): RunReport {
  return {
    ...run,
    id: redactAccountMaterial(run.id),
    scenarioId: redactAccountMaterial(run.scenarioId),
    scenarioContentHash: redactAccountMaterial(run.scenarioContentHash),
    steps: run.steps.map((step) => ({
      id: redactAccountMaterial(step.id),
      type: redactAccountMaterial(step.type),
      status: step.status,
      ...(step.transactionHash && { transactionHash: redactAccountMaterial(step.transactionHash) }),
      ...(step.ledger !== undefined && { ledger: step.ledger }),
      ...(step.stellarTransactionCode && { stellarTransactionCode: redactAccountMaterial(step.stellarTransactionCode) }),
      ...(step.stellarOperationCodes && { stellarOperationCodes: step.stellarOperationCodes.map(redactAccountMaterial) }),
      message: redactAccountMaterial(step.message),
    })),
    assertions: run.assertions.map((assertion) => ({
      type: assertion.type,
      status: assertion.status,
      expected: sanitizeAssertionValue(assertion.expected),
      actual: sanitizeAssertionValue(assertion.actual),
      message: redactAccountMaterial(assertion.message),
      ...(assertion.subject && { subject: assertion.subject }),
    })),
    ...(run.error && {
      error: {
        code: redactAccountMaterial(run.error.code),
        message: redactAccountMaterial(run.error.message),
        category: run.error.category,
        retryable: run.error.retryable,
        ...(run.error.failedStepId && { failedStepId: redactAccountMaterial(run.error.failedStepId) }),
        ...(run.error.stellarTransactionCode && { stellarTransactionCode: redactAccountMaterial(run.error.stellarTransactionCode) }),
        ...(run.error.stellarOperationCodes && { stellarOperationCodes: run.error.stellarOperationCodes.map(redactAccountMaterial) }),
      },
    }),
  };
}

function sanitizeAssertionValue(value: RunReport["assertions"][number]["expected"]): typeof value {
  if (typeof value === "string") return redactAccountMaterial(value);
  if (Array.isArray(value)) return value.map(sanitizeUnknownAssertionValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !isSensitiveReportKey(key))
      .map(([key, item]) => [redactAccountMaterial(key), sanitizeUnknownAssertionValue(item)]));
  }
  return value;
}

function sanitizeUnknownAssertionValue(value: unknown): unknown {
  if (typeof value === "string") return redactAccountMaterial(value);
  if (Array.isArray(value)) return value.map(sanitizeUnknownAssertionValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !isSensitiveReportKey(key))
      .map(([key, item]) => [redactAccountMaterial(key), sanitizeUnknownAssertionValue(item)]));
  }
  return value;
}

function isSensitiveReportKey(key: string): boolean {
  return /^(?:secret|secretseed|seed|secretkey|accountkey|publickey|privatekey|signedxdr|xdr)$/.test(key.replace(/[_-]/g, "").toLowerCase());
}

function redactAccountMaterial(value: string): string {
  return value.replace(/[SG][A-Z2-7]{55}/g, "[REDACTED]");
}

function isTerminal(run: RunReport): boolean {
  return run.status === "passed" || run.status === "failed";
}
