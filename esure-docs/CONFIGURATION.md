# Environment variable reference

> **Testnet only.** Esure MVP is locked to the official Stellar Testnet. `STELLAR_HORIZON_URL` must contain the string `testnet` and `STELLAR_FRIENDBOT_URL` must be exactly `https://friendbot.stellar.org`; the backend rejects any other values at startup.

## Variable reference

| Variable | Package | Default | Range / Allowed values | Secret? | Description |
|---|---|---|---|---|---|
| `HOST` | backend | `127.0.0.1` | Any valid bind address | No | Interface the HTTP server binds to. Set to `0.0.0.0` in containerised deployments. |
| `PORT` | backend | `3001` | 1–65535 (integer) | No | TCP port the HTTP server listens on. |
| `LOG_LEVEL` | backend | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | No | Pino log level. Use `debug` or `trace` only in development; they are very verbose. |
| `STELLAR_HORIZON_URL` | backend | `https://horizon-testnet.stellar.org` | Must be HTTPS and contain `testnet` | No | Horizon base URL. Locked to Testnet — any non-testnet URL throws at startup. |
| `STELLAR_FRIENDBOT_URL` | backend | `https://friendbot.stellar.org` | Must be exactly `https://friendbot.stellar.org` | No | Friendbot base URL. Locked to the official Testnet friendbot — any other URL throws at startup. |
| `RUN_TIMEOUT_MS` | backend | `120000` | 1000–600000 (integer, ms) | No | Maximum wall-clock time a scenario run may take before it is forcibly cancelled. |
| `STEP_TIMEOUT_MS` | backend | `30000` | 500–120000 (integer, ms) | No | Maximum wall-clock time a single step within a run may take. |
| `SHUTDOWN_TIMEOUT_MS` | backend | `30000` | 1000–120000 (integer, ms) | No | Graceful-shutdown window: how long the server waits for in-flight requests to drain before exiting. |
| `MAX_CONCURRENT_RUNS` | backend | `2` | 1–20 (integer) | No | Maximum number of scenario runs that may execute simultaneously. |
| `MAX_CONCURRENT_FRIENDBOT_REQUESTS` | backend | `5` | 1–50 (integer) | No | Per-run cap on concurrent Friendbot funding calls. Global peak can reach `MAX_CONCURRENT_RUNS × this value`. |
| `MAX_STORED_RUNS` | backend | `500` | 10–10000 (integer) | No | Maximum run results kept in the in-memory catalogue before the oldest are evicted. |
| `RUN_RETENTION_MS` | backend | `3600000` | 60000–86400000 (integer, ms) | No | How long a completed run result is kept before eviction (1 hour default). |
| `RATE_LIMIT_MAX` | backend | `120` | 1–10000 (integer) | No | Maximum requests per IP within the rate-limit window (all endpoints). |
| `RUN_RATE_LIMIT_MAX` | backend | `10` | 1–1000 (integer) | No | Maximum run-start requests per IP within the rate-limit window. |
| `RATE_LIMIT_WINDOW_MS` | backend | `60000` | 1000–3600000 (integer, ms) | No | Sliding window duration for both rate limiters. |
| `BODY_LIMIT_BYTES` | backend | `16384` | 1024–1048576 (integer, bytes) | No | Maximum request body size accepted by the HTTP server (16 KB default). |
| `METRICS_ENABLED` | backend | `false` | `true`, `false` | No | Enables the Prometheus metrics endpoint when `true`. |
| `PERSISTENCE_MODE` | backend | `disabled` | `disabled`, `published` | No | Set to `published` to activate PostgreSQL-backed storage. Requires `DATABASE_URL`. Startup fails closed if `published` is set without a database URL. |
| `RUN_PERSISTENCE_ENABLED` | backend | `false` | `true`, `false` | No | Persists completed run reports to the database. Requires `PERSISTENCE_MODE=published`. |
| `DATABASE_URL` | backend | _(none)_ | PostgreSQL connection string | **Yes — never commit** | Connection string used by the long-running web process. Required when `PERSISTENCE_MODE=published`. Use your hosting provider's secret environment variables. |
| `DATABASE_MIGRATION_URL` | backend | _(none)_ | PostgreSQL connection string | **Yes — never commit** | Connection string for the `db:migrate` and `db:reconcile` commands only. Must never be set for the web process — the migration role carries DDL privileges the application role must not have. |
| `DATABASE_POOL_MAX` | backend | `5` | 1–20 (integer) | No | Maximum connections in the PostgreSQL connection pool. |
| `DATABASE_CONNECTION_TIMEOUT_MS` | backend | `5000` | 500–30000 (integer, ms) | No | Timeout for acquiring a connection from the pool. |
| `DATABASE_QUERY_TIMEOUT_MS` | backend | `5000` | 100–30000 (integer, ms) | No | Timeout for a single database query. |
| `DATABASE_IDLE_TIMEOUT_MS` | backend | `10000` | 1000–60000 (integer, ms) | No | Time before an idle connection is released back to the pool. |
| `IDEMPOTENCY_MAX_ENTRIES` | backend | `1000` | 1–100000 (integer) | No | _Not in `.env.example`; configure only when tuning._ Maximum in-flight idempotency entries in the per-process store. Once reached, new keyed requests receive a 503 until entries expire. |
| `IDEMPOTENCY_RETENTION_MS` | backend | `86400000` | 60000–604800000 (integer, ms) | No | _Not in `.env.example`; configure only when tuning._ Lifetime of an idempotency entry (24 hours default). Should be at least as long as your client's retry window. |
| `SCENARIO_DIRECTORY` | backend | _(none)_ | Absolute path to a directory | No | Optional directory of additional `.json`, `.yaml`, or `.yml` Scenario Schema v1 files to load alongside the built-in scenarios. |
| `ESURE_BACKEND_URL` | frontend | `http://127.0.0.1:3001` | Any valid HTTP/HTTPS URL | No | Base URL the frontend uses to reach the backend API. Set to the public backend URL in production. |

---

## Secret handling

`DATABASE_URL` and `DATABASE_MIGRATION_URL` are PostgreSQL connection strings that contain credentials. Never commit them to source control — not even in a `.env` file checked into the repository.

**How to supply them safely:**

- **Vercel** — add them under *Project → Settings → Environment Variables* and mark each one as sensitive.
- **Render** — add them under *Service → Environment* and use the secret-file or environment-group features.
- Any other hosting provider that offers encrypted secret environment variables follows the same principle: set the values in the provider's UI or CLI, and let the platform inject them at runtime.

**`DATABASE_MIGRATION_URL` must never be set for the web process.** It is accepted only by the `db:migrate` and `db:reconcile` commands, which are run as one-off admin tasks. The migration role carries DDL privileges (schema changes, table creation, constraint management) that the application role used by the web process must never hold. Keep them strictly separated.

---

## Example `.env` for local development

This file is safe to commit because all secret fields use placeholder values. Replace the placeholders before running.

```dotenv
HOST=127.0.0.1
PORT=3001
LOG_LEVEL=info

# Testnet — do not change these values
STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org
STELLAR_FRIENDBOT_URL=https://friendbot.stellar.org

RUN_TIMEOUT_MS=120000
STEP_TIMEOUT_MS=30000
SHUTDOWN_TIMEOUT_MS=30000
MAX_CONCURRENT_RUNS=2
MAX_CONCURRENT_FRIENDBOT_REQUESTS=5
MAX_STORED_RUNS=500
RUN_RETENTION_MS=3600000

RATE_LIMIT_MAX=120
RUN_RATE_LIMIT_MAX=10
RATE_LIMIT_WINDOW_MS=60000
BODY_LIMIT_BYTES=16384

METRICS_ENABLED=false

# Set to published and supply DATABASE_URL to enable PostgreSQL persistence.
PERSISTENCE_MODE=disabled
RUN_PERSISTENCE_ENABLED=false

# Replace with real credentials — never commit the actual values.
# DATABASE_URL=postgresql://esure_application:CHANGE_ME@localhost:5432/esure
# DATABASE_MIGRATION_URL is for db:migrate / db:reconcile only; never set for the web process.
# DATABASE_MIGRATION_URL=postgresql://esure_migrations:CHANGE_ME@localhost:5432/esure

DATABASE_POOL_MAX=5
DATABASE_CONNECTION_TIMEOUT_MS=5000
DATABASE_QUERY_TIMEOUT_MS=5000
DATABASE_IDLE_TIMEOUT_MS=10000
```

**Frontend** (`.env` in `esure-frontend/`):

```dotenv
ESURE_BACKEND_URL=http://127.0.0.1:3001
```
