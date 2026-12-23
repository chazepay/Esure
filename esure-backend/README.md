# Esure Backend

The API and scenario runner for Esure, an open-source testing toolkit for
Stellar payments.

## Requirements

- Node.js 20 or newer
- Network access to Stellar Testnet for live runs
- PostgreSQL 13+ only when the optional published persistence mode is enabled

## Setup

```bash
npm install
copy .env.example .env
npm run dev
```

The API listens on `http://localhost:3001` by default.

## Commands

```bash
npm run dev        # start with file watching
npm run build      # compile TypeScript
npm test           # run unit/API tests
npm run typecheck  # check types without emitting files
npm run check      # typecheck and test
npm run bench:stores -- 833 20 # offline bounded-store latency benchmark
npm run recover:orphaned-runs -- --age-ms=3600000 # dry-run stale persisted reports
```

Orphan recovery defaults to a read-only dry-run. Review the eligible count,
then pass `--apply` to mark stale nonterminal reports failed with an
`ORPHANED_RUN` error; for example, `npm run recover:orphaned-runs --
--age-ms=3600000 --apply`. The command only updates report state and never
replays transactions. Reports newer than the age threshold and already
terminal reports are excluded. The age threshold must be at least
`RUN_TIMEOUT_MS`, preventing recovery before a normally executing run has
reached its configured timeout. It requires the published PostgreSQL
configuration (`DATABASE_URL`) and remains Testnet-only.

On Windows, embedded PostgreSQL integration tests (including the Postgres
run-store integration suite) are skipped when the required Visual C++ runtime
library is unavailable. See
[Embedded PostgreSQL integration tests on Windows](../esure-docs/EMBEDDED_POSTGRES_WINDOWS.md)
for the skip condition, how to identify it in Vitest output, supported runtime
setup without bundling binaries, and the command to rerun the integration test.

The default runner limits each step to 30 seconds, each run to 120 seconds,
graceful shutdown to 30 seconds, and concurrent execution to two runs. The
shutdown deadline can be configured from 1 to 120 seconds with
`SHUTDOWN_TIMEOUT_MS`. Request rates, in-memory retention, body size, and
concurrency are configurable through the bounded values documented in
`.env.example`. The process-local idempotency store defaults to 1,000 entries
and 24 hours (`IDEMPOTENCY_MAX_ENTRIES` and `IDEMPOTENCY_RETENTION_MS`); its
capacity is bounded from 1 to 100,000 and retention from 1 minute to 7 days.
Idempotency retention is independent of run-report retention
(`RUN_RETENTION_MS`, default 1 hour, maximum 24 hours). A replay can therefore
still return existing run metadata after its report has expired; clients that
need the report should retrieve it promptly.

## Initial endpoints

- `GET /health`
- `GET /ready`
- `GET /metrics` (opt-in; disabled by default)
- `GET /api/v1/scenarios`
- `GET /api/v1/scenarios/:scenarioId`
- `GET /api/v1/scenarios/:scenarioId/versions`
- `GET /api/v1/scenarios/:scenarioId/versions/:version`
- `GET /api/v1/scenarios/:scenarioId/versions/:version/export?format=json|yaml`
- `POST /api/v1/scenarios/validate`
- `POST /api/v1/runs`
- `POST /api/v1/runs/definitions`
- `GET /api/v1/runs/:runId`
- `GET /api/v1/runs/:runId/report`
- `GET /openapi.json`

Start a live Testnet run:

```bash
curl -X POST http://localhost:3001/api/v1/runs \
  -H "content-type: application/json" \
  -d '{"scenarioId":"issued-asset-payment","inputs":{}}'
```

Run state is stored in memory by default and is lost when the process restarts.
To persist sanitized run reports in PostgreSQL, set
`PERSISTENCE_MODE=published`, configure `DATABASE_URL`, run the migrations, and
set `RUN_PERSISTENCE_ENABLED=true`. Run persistence defaults to disabled, and
the API report format remains unchanged. Generated Testnet secret keys and
account keys are never included in persisted reports.

### Metrics operator reference

Process-local aggregate execution metrics are available at `GET /metrics` only
when `METRICS_ENABLED=true`; the default is `false`. The route responds with
`Content-Type: text/plain; version=0.0.4` (Prometheus text exposition format)
and `Cache-Control: no-store`. No external monitoring dependency is required;
any Prometheus-compatible scraper can read the plain-text output.

Metric names, types, labels, and units:

| Metric | Type | Labels | Unit / meaning |
| --- | --- | --- | --- |
| `esure_active_runs` | gauge | none | Count of currently admitted active runs. |
| `esure_terminal_runs_total` | counter | `outcome="passed"` or `outcome="failed"` | Number of runs that reached a terminal state, per outcome. |
| `esure_rejected_run_starts_total` | counter | `reason="capacity"` or `reason="draining"` | Number of run starts rejected before admission, per reason. |
| `esure_run_duration_seconds_sum` | summary sum | none | Total observed run duration in seconds (accumulated milliseconds divided by 1000). |
| `esure_run_duration_seconds_count` | counter | none | Number of terminal runs included in the duration sum. |

Sanitized sample output (values are illustrative):

```text
# HELP esure_active_runs Number of currently admitted active runs.
# TYPE esure_active_runs gauge
esure_active_runs 1
# HELP esure_terminal_runs_total Number of runs that reached a terminal state.
# TYPE esure_terminal_runs_total counter
esure_terminal_runs_total{outcome="passed"} 4
esure_terminal_runs_total{outcome="failed"} 1
# HELP esure_rejected_run_starts_total Number of run starts rejected before admission.
# TYPE esure_rejected_run_starts_total counter
esure_rejected_run_starts_total{reason="capacity"} 2
esure_rejected_run_starts_total{reason="draining"} 0
# HELP esure_run_duration_seconds Run duration in seconds.
# TYPE esure_run_duration_seconds summary
esure_run_duration_seconds_sum 12.345
esure_run_duration_seconds_count 5
```

Reset semantics: all values are process-local aggregates. They reset to zero
when the process restarts and are not shared between backend instances, so
scrape each instance separately and expect counters to restart from zero.

Access configuration: the endpoint is not authenticated and exposes
process-level operational data. Keep it on a private network or restrict it at
the reverse proxy to trusted monitoring systems. Do not expose it publicly.
=======

The backend logger emits structured `run.started`, `run.completed`, and
`run.failed` events for accepted scenario runs. Events include the run ID,
scenario ID and version, request ID, status, and duration; failures include
only a safe error code. Request bodies, generated secrets, transaction
envelopes, and raw upstream responses are not logged.

P2.0-P2.2 optionally persist only the published scenario catalogue. The default
`PERSISTENCE_MODE=disabled` preserves the P1 path. Published mode is fail-closed
and requires separately applied checksummed migrations and reconciled fixtures;
see `../esure-docs/PERSISTENCE.md`.

Bundled scenarios are declarative files in `scenarios/`. Set
`SCENARIO_DIRECTORY` to load additional bounded JSON/YAML definitions at startup,
or submit a definition directly to `/api/v1/runs/definitions`. Definitions are
validated before account generation or network access. See
`../esure-docs/SCENARIOS.md` and `/openapi.json` for Schema v1 and API details.

Run the opt-in live smoke test only when real Testnet access is intended:

macOS / Linux:

```bash
RUN_STELLAR_SMOKE=1 npm test -- test/testnet-smoke.test.ts
```

Windows PowerShell:

```powershell
$env:RUN_STELLAR_SMOKE="1"
npm test -- test/testnet-smoke.test.ts
Remove-Item Env:RUN_STELLAR_SMOKE
```

The same smoke test runs on a daily GitHub Actions schedule. Normal pull-request
tests remain deterministic and make no external network calls.

The smoke suite includes `payment-with-memo` version 2, which attaches a bounded
text memo and checks `transactionMemoEquals` against Horizon's confirmed
transaction. To run just this scenario, set `RUN_STELLAR_SMOKE=1` as above and use
`npm test -- test/testnet-smoke.test.ts -t payment-with-memo`.

## Safety

The runner is locked to Stellar Testnet. Scenario Schema v1 accepts only
generated accounts, native/issued assets, `changeTrust`, and `payment`. It
rejects secret seeds, arbitrary transaction envelopes, URLs, scripts, raw XDR,
unknown properties, unresolved references, and definitions above its resource
budgets.
