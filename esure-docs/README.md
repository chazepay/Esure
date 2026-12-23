# Esure Docs

The documentation source for the Esure project.

## Product definition

- [MVP specification](./MVP.md)
- [System architecture](./ARCHITECTURE.md)
- [Backend API contract](./API.md)
- [Scenario format](./SCENARIOS.md)
- [Terminology glossary](./GLOSSARY.md)
- [Issued asset payment lifecycle](./LIFECYCLE_ISSUED_ASSET_PAYMENT.md)
- [Backlog and issue status](./BACKLOG.md)
- [Environment variable reference](./CONFIGURATION.md)
- [Embedded PostgreSQL integration tests on Windows](./EMBEDDED_POSTGRES_WINDOWS.md)

## Planned content

- Product overview and quick start
- Scenario authoring guide
- Frontend and backend integration guides
- API reference
- Soroban contract reference
- Architecture and security decisions
- Maintainer and contributor guides

## Status

The MVP contract is defined. Implementation should follow the phases and exit
criteria in `MVP.md`.

## Troubleshooting

This section covers the most common runtime errors and slow-response conditions.
For the full list of error codes and their envelope format, see [API.md](./API.md#error-codes).
For idempotency behaviour in CI pipelines, see [CI_INTEGRATION.md](./CI_INTEGRATION.md).

---

### HTTP 400 — `INVALID_REQUEST` / `INVALID_SCENARIO`

**What it means.**
`INVALID_REQUEST` is returned when the request body, headers, or query parameters
fail basic validation (missing required fields, wrong types, malformed UUIDs, etc.).
`INVALID_SCENARIO` is returned when the scenario definition itself is structurally
valid JSON/YAML but violates a semantic constraint — for example: more than one
native asset declared, an identifier referenced in an assertion that does not
match any step, a stroop amount outside the signed 64-bit range, or a payload
larger than 16 384 bytes.

**How to diagnose.**
Inspect the `error.message` and `error.details` fields in the response envelope;
they name the offending field and the violated rule.
Validate a scenario definition without executing it:

```bash
curl -s -X POST http://localhost:3001/api/v1/scenarios/validate \
  -H "Content-Type: application/json" \
  -d @your-scenario.json
```

Retrieve the canonical JSON Schema for the scenario format and check your
definition against it:

```bash
curl -s http://localhost:3001/api/v1/schemas/scenario-v1.json
```

Note that the JSON Schema alone does not express every semantic constraint
(see [API.md](./API.md#canonical-scenario-schema)); use the `/validate` endpoint
for a complete check. Never include raw secret keys in a scenario definition or
in any request body.

---

### HTTP 409 — Conflict codes

#### `IDEMPOTENCY_CONFLICT`

**What it means.**
You reused an `Idempotency-Key` header value with a request body that differs
from the one that originally created it. The server rejects the new request to
prevent accidental double-submission.

**What to do.**
Use a fresh, unique `Idempotency-Key` for each logically distinct run.
See [CI_INTEGRATION.md](./CI_INTEGRATION.md) for key-generation patterns
suitable for pipelines. To inspect the run that owns the existing key,
query the run ID that was returned when the key was first used:

```bash
curl -s http://localhost:3001/api/v1/runs/<runId>
```

#### `SCENARIO_VERSION_MISMATCH`

**What it means.**
You supplied a `scenarioVersion` integer in `POST /api/v1/runs`, but the
backend is running in bundled (disabled) mode and the requested version does
not match the bundled version for that scenario.

**What to do.**
Omit `scenarioVersion` to execute the latest bundled version, or align the
value you send with the version reported by:

```bash
curl -s http://localhost:3001/api/v1/scenarios/<scenarioId>
```

#### `RUN_NOT_COMPLETE`

**What it means.**
You called `GET /api/v1/runs/{runId}/report` on a run whose status is still
`requested`, `validating`, or `running`. The report attachment is only
available once the run reaches a terminal status (`passed` or `failed`).

**What to do.**
Poll the run status first, then fetch the report:

```bash
# Check run status
curl -s http://localhost:3001/api/v1/runs/<runId>

# Fetch the report only after status is "passed" or "failed"
curl -s http://localhost:3001/api/v1/runs/<runId>/report -o report.json
```

---

### HTTP 429 — `RATE_LIMITED`

**What it means.**
The backend has received more requests than it is configured to serve within
its rate-limit window and is shedding excess load.

**What to do.**
Back off and retry with exponential delay. The response may include a
`Retry-After` header; honour it when present. If you are running many
scenarios in parallel (e.g., in CI), serialise them or introduce a short
inter-request delay. Check the backend logs or the health endpoint for
current load:

```bash
curl -s http://localhost:3001/health
```

---

### HTTP 503 — `IDEMPOTENCY_CAPACITY` / runner at capacity

#### `IDEMPOTENCY_CAPACITY`

**What it means.**
The in-memory idempotency store has reached its cap of 1 000 entries.
No new `Idempotency-Key` values can be accepted until existing entries
expire (entries are retained for 24 hours from creation).

**What to do.**
Either wait for older entries to age out, or reuse a key that is already
stored (sending an identical request with that key replays the original run).
In persistent high-throughput environments, note that the store is
process-local; a backend restart clears all entries. See
[API.md — Capacity](./API.md#capacity) for details.

#### Runner at capacity (generic 503)

**What it means.**
The scenario runner has no free worker slots. The backend is busy executing
other runs.

**What to do.**
Retry after a short delay. Check server health to confirm the backend is
otherwise responsive:

```bash
curl -s http://localhost:3001/health
```

---

### Slow or unresponsive Testnet

**Cause.**
Testnet performance depends on Stellar's public infrastructure. Two common
causes of slow runs are:

- **Friendbot rate limits.** Friendbot (the Testnet faucet) rate-limits funding
  requests. If multiple runs request funded accounts in quick succession, some
  requests may be queued or rejected with `FRIENDBOT_UNAVAILABLE`.
- **Horizon delays.** The public Horizon instance can experience elevated
  latency or brief outages, causing step execution to stall while waiting for
  transaction confirmations.

**What to do.**

1. Check whether Testnet is degraded. Query the health endpoint and review the
   step `durationMs` values in a completed run report to identify which step is
   stalling:

   ```bash
   curl -s http://localhost:3001/health
   curl -s http://localhost:3001/api/v1/runs/<runId>
   ```

2. Retry the run after a short pause. The `retryable` field in the run's
   `error` object indicates whether a retry is likely to succeed.

3. Space out runs that each require Friendbot-funded accounts. Avoid bursting
   many scenario runs simultaneously on Testnet.

4. For sustained Horizon delays, consult the Stellar status page or switch to a
   self-hosted Horizon instance for local development.

---

### Expired run reports (404 on `GET /runs/{id}/report`)

**What it means.**
Run reports are held in memory and expire after **1 hour** by default
(controlled by the `RUN_RETENTION_MS` environment variable). Once a report
expires, `GET /api/v1/runs/{runId}/report` returns `404`. The idempotency
store retains keys for 24 hours, so a replay within that window will return
the original run metadata, but the report attachment will be gone.

**How to diagnose.**
Distinguish expiry from a wrong run ID:

```bash
# Returns 404 if the run is unknown or its report has expired
curl -s -o /dev/null -w "%{http_code}" \
  http://localhost:3001/api/v1/runs/<runId>/report

# Returns run metadata if the run record still exists in the idempotency store
curl -s http://localhost:3001/api/v1/runs/<runId>
```

**What to do.**
Download the report promptly after the run completes — do not rely on fetching
it hours later. In CI pipelines, fetch and archive the report immediately
after polling for a terminal status. If you need longer retention, increase
`RUN_RETENTION_MS` in the backend environment configuration. See
[API.md — Expired reports](./API.md#expired-reports) for the interaction
between idempotency replay and report expiry.
