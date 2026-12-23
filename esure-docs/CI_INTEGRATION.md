# Esure CI Integration Guide

> [!NOTE]
> The CLI is not yet published to npm. These examples run it from source.

The Esure CLI can be integrated into continuous integration pipelines to automatically
test Stellar payment flows, trustline behavior, and transaction handling on Testnet.
For copy-ready shell workflows—including suites, JSON parsing, report files, and
pre-commit validation—see the CLI README's
[Common Workflows](../esure-cli/README.md#common-workflows) section.

## Quick Start

```yaml
# .github/workflows/stellar-tests.yml
name: Stellar Integration Tests

on: [push, pull_request]

jobs:
  test-stellar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      
      - name: Install ESURE
        run: |
          cd esure-cli
          npm ci
          npm run build
      
      - name: Run Stellar scenario tests
        run: |
          cd esure-cli && node dist/cli.js run xlm-payment --output json
```

## Exit Codes

Esure CLI returns proper exit codes for CI integration:

- **0**: Success - All steps and assertions passed, or validation (`validate` / `report validate`) succeeded
- **1**: Failure - One or more steps/assertions failed, validation error, invalid/oversized report, or execution error

CI pipelines automatically fail when exit code is non-zero. See
[Offline Report Validation in CI](CI_INTEGRATION.md#offline-report-validation-in-ci) for report-specific exit behavior.

## JSON Output for Parsing

Use `--output json` to get machine-readable results:

```bash
cd esure-cli && node dist/cli.js run xlm-payment --output json
```

### Success Output

```json
{
  "scenarioId": "xlm-payment",
  "scenarioVersion": 1,
  "status": "passed",
  "steps": [
    {
      "id": "fund-accounts",
      "type": "fundAccounts",
      "status": "passed",
      "message": "Test accounts funded."
    },
    {
      "id": "send-xlm",
      "type": "payment",
      "status": "passed",
      "transactionHash": "abc123...",
      "ledger": 12345,
      "message": "Confirmed."
    }
  ],
  "assertions": [
    {
      "type": "balanceChangedBy",
      "status": "passed",
      "expected": "5",
      "actual": "5",
      "message": "Balance for recipient/xlm changed by 5."
    }
  ],
  "summary": {
    "stepsPassed": 2,
    "stepsFailed": 0,
    "assertionsPassed": 1,
    "assertionsFailed": 0
  }
}
```

### Failure Output

```json
{
  "scenarioId": "insufficient-balance",
  "scenarioVersion": 1,
  "status": "failed",
  "steps": [...],
  "assertions": [...],
  "summary": {
    "stepsPassed": 1,
    "stepsFailed": 1,
    "assertionsPassed": 0,
    "assertionsFailed": 1
  }
}
```

## JUnit XML Output

Use `--junit <path>` (or its alias `--junit-file <path>`) with `run` or `run-suite` to write a JUnit XML report artifact for CI test viewers. All scenarios remain Testnet-only; JUnit output is written to disk independently of `--output human` or `--output json`.

```bash
# Single scenario
cd esure-cli && node dist/cli.js run xlm-payment --junit ./junit-xlm-payment.xml

# Multi-scenario suite (continue on failure)
cd esure-cli && node dist/cli.js run-suite xlm-payment issued-asset-payment --junit ./junit-suite.xml

# Multi-scenario suite with fail-fast (marks remaining scenarios as skipped)
cd esure-cli && node dist/cli.js run-suite xlm-payment issued-asset-payment --fail-fast --junit ./junit-suite.xml --overwrite
```

- **Overwrite protection and atomic writes**: The CLI writes to a temporary sibling file and renames it atomically so partial writes do not leave corrupt XML. If the target file already exists, the CLI fails with exit code `1` unless `--overwrite` is passed.
- **When JUnit XML is written vs. omitted**:
  - `esure run`: writes JUnit XML on pass, step/assertion failure, scenario load/validation error, and Testnet execution error.
  - `esure run-suite`: validates all targets (and enforces the 50-scenario cap and duplicate check) before network execution. Pre-execution validation errors exit `1` without writing a JUnit file. Once execution starts, per-scenario execution errors are recorded as `<error>` test cases and the JUnit file is written at suite completion.
  - Signal/timeout aborts (`SIGINT` exit `130`, `SIGTERM` exit `143`, or `--timeout-ms` exit `1`) terminate before artifact writing.

### Element Mapping

| Esure concept | JUnit XML element | Attributes and details |
| --- | --- | --- |
| Invocation (`run` or `run-suite`) | `<testsuites>` | `name="esure"`, aggregated `tests`, `failures`, `errors`, plus `skipped` (included **only** when `skipped > 0`) |
| Scenario | `<testsuite>` | One per scenario in target order; `name="<scenarioId>"` (or raw target path/ID if `esure run` failed before loading the scenario), `tests`, `failures`, `errors`, plus `skipped="1"` on skipped suites |
| Passing step | `<testcase .../>` | `classname="<scenarioId>"`, `name="step <step.id>: <step.message>"`, `time="0"` |
| Failing step | `<testcase>` + `<failure>` | `<failure message="<step.message>" type="<step.type>"><step.message></failure>`; increments `failures` |
| Passing assertion | `<testcase .../>` | `classname="<scenarioId>"`, `name="assertion <assertion.type>: <assertion.message>"`, `time="0"` |
| Failing assertion | `<testcase>` + `<failure>` | `<failure message="<assertion.message>" type="<assertion.type>"><assertion.message></failure>`; increments `failures` |
| Scenario / execution error | `<testcase>` + `<error>` | Synthetic `<testcase classname="<scenarioId>" name="execution" time="0">` with `<error message="<error.message>" type="ExecutionError"><error.message></error>`; increments `errors` (not `failures`) and counts as `1` test |
| Skipped scenario (`run-suite --fail-fast`) | `<testcase>` + `<skipped/>` | Synthetic `<testcase classname="<scenarioId>" name="execution" time="0"><skipped/></testcase>` inside a `<testsuite ... tests="1" failures="0" errors="0" skipped="1">`; counts as `1` test and `1` skipped |

- **Expected ledger failures**: Negative-test scenarios (for example, `insufficient-xlm-balance`) where a Testnet operation fails with the expected ledger result code are marked `passed` by the ledger gateway and emitted as passing `<testcase .../>` elements with no `<failure>`.
- **Escaping and sanitization**: All user-visible strings (`scenarioId`, step/assertion identifiers, types, and messages) are XML-escaped (`&`, `<`, `>`, `"`, `'`). Ephemeral Testnet secret seeds are never serialized into JUnit output.

### Duration Semantics

- Every `<testcase>` emits a fixed `time="0"` attribute (in seconds).
- `<testsuites>` and `<testsuite>` elements do **not** emit `time` or `timestamp` attributes.
- `time="0"` is a schema-compatibility placeholder so strict JUnit parsers accept the artifact while keeping output deterministic. Per-step, per-assertion, and per-scenario wall-clock durations are not currently measured in JUnit XML.
- Do not use JUnit `time` values for Testnet latency tracking, slow-test alerts, or timing-based test splitting. Use your CI job step duration or JSON report timestamps when elapsed timing is needed.

### Sanitized Examples

All examples below use sanitized Testnet-only scenario names and messages with no secrets, Mainnet configuration, or real-value assets.

#### Passing Scenario (`esure run xlm-payment --junit results.xml`)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="esure" tests="3" failures="0" errors="0">
  <testsuite name="xlm-payment" tests="3" failures="0" errors="0">
    <testcase classname="xlm-payment" name="step fund-accounts: Test accounts funded." time="0"/>
    <testcase classname="xlm-payment" name="step send-xlm: Confirmed." time="0"/>
    <testcase classname="xlm-payment" name="assertion balanceChangedBy: Balance for recipient/xlm changed by 5." time="0"/>
  </testsuite>
</testsuites>
```

#### Step and Assertion Failures (with XML Escaping)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="esure" tests="2" failures="2" errors="0">
  <testsuite name="xlm-payment" tests="2" failures="2" errors="0">
    <testcase classname="xlm-payment" name="step send-xlm: Transaction submission timed out &amp; failed" time="0">
      <failure message="Transaction submission timed out &amp; failed" type="payment">Transaction submission timed out &amp; failed</failure>
    </testcase>
    <testcase classname="xlm-payment" name="assertion accountExists: Account does not exist &lt;timeout&gt;" time="0">
      <failure message="Account does not exist &lt;timeout&gt;" type="accountExists">Account does not exist &lt;timeout&gt;</failure>
    </testcase>
  </testsuite>
</testsuites>
```

#### Suite Run with Execution Error and `--fail-fast` Skipped Scenario

```xml
<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="esure" tests="3" failures="0" errors="1" skipped="1">
  <testsuite name="xlm-payment" tests="1" failures="0" errors="0">
    <testcase classname="xlm-payment" name="step send-xlm: Confirmed." time="0"/>
  </testsuite>
  <testsuite name="issued-asset-payment" tests="1" failures="0" errors="1">
    <testcase classname="issued-asset-payment" name="execution" time="0">
      <error message="Friendbot could not be reached" type="ExecutionError">Friendbot could not be reached</error>
    </testcase>
  </testsuite>
  <testsuite name="path-payment" tests="1" failures="0" errors="0" skipped="1">
    <testcase classname="path-payment" name="execution" time="0"><skipped/></testcase>
  </testsuite>
</testsuites>
```

### Common CI Consumer Differences

| CI Consumer | Upload / Publish Mechanism | Grouping & Status Display | Important Quirks with Esure JUnit Output |
| --- | --- | --- | --- |
| **GitHub Actions** | Third-party reporter action (e.g., `dorny/test-reporter`, `mikepenz/action-junit-report`) + `actions/upload-artifact` with `if: always()` | Groups by `testsuite name` or `classname` (both equal `scenarioId`); shows `<failure>`, `<error>`, and `<skipped/>` in Check Runs | No native JUnit UI; reporters typically need `permissions: checks: write`. Displays `0s` per test due to `time="0"`. |
| **GitLab CI** | Native `artifacts:reports:junit` with `artifacts:when: always` | Groups by `testsuite name` and `classname`; counts both `<failure>` and `<error>` as failed, `<skipped/>` as skipped | `when: always` is required so failed CLI runs (exit `1`) still publish XML. Missing `time` on `<testsuite>` is tolerated; durations display as `0.00s`. |
| **Jenkins** | JUnit Plugin (`junit 'results/*.xml'`) inside `post { always { ... } }` | Uses `classname` as class grouping; distinguishes Failures vs. Errors and tracks Skipped | Fails the post-step if no XML exists (e.g., `run-suite` pre-execution validation failure) unless `allowEmptyResults: true` is set. |
| **CircleCI** | `store_test_results` pointing to a **directory** (e.g., `test-results/esure`) | Groups by `classname` and `name`; treats both `<failure>` and `<error>` as failed | Requires a directory containing `.xml` files, not a file path. `circleci tests split --split-by=timings` cannot balance tests meaningfully because `time="0"`. |
| **Azure Pipelines** | `PublishTestResults@2` (`testResultsFormat: 'JUnit'`) with `condition: succeededOrFailed()` | Groups by `testsuite` / `classname`; counts `<failure>` and `<error>` as failed, `<skipped/>` as skipped | `condition: succeededOrFailed()` is required on exit `1`. Displays `0ms` duration for each test case. |

#### GitHub Actions JUnit Example

```yaml
- name: Run Stellar Testnet suite
  working-directory: ./esure-cli
  run: |
    mkdir -p ../test-results
    node dist/cli.js run-suite xlm-payment issued-asset-payment \
      --junit ../test-results/esure-junit.xml --overwrite

- name: Upload JUnit XML artifact
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: esure-junit-results
    path: test-results/esure-junit.xml
```

#### GitLab CI JUnit Example

```yaml
test-stellar:
  image: node:20
  stage: test
  script:
    - cd esure-cli
    - npm ci
    - npm run build
    - node dist/cli.js run-suite xlm-payment issued-asset-payment --junit ../esure-junit.xml --overwrite
  artifacts:
    when: always
    reports:
      junit: esure-junit.xml
```

#### CircleCI JUnit Example

```yaml
- run:
    name: Run Stellar Testnet suite
    command: |
      mkdir -p test-results/esure
      cd esure-cli && node dist/cli.js run-suite xlm-payment issued-asset-payment \
        --junit ../test-results/esure/results.xml --overwrite
- store_test_results:
    path: test-results
```

#### Jenkins JUnit Example

```groovy
stage('Stellar Testnet Suite') {
  steps {
    sh '''
      mkdir -p test-results
      cd esure-cli && node dist/cli.js run-suite xlm-payment issued-asset-payment \
        --junit ../test-results/esure-junit.xml --overwrite
    '''
  }
  post {
    always {
      junit allowEmptyResults: true, testResults: 'test-results/*.xml'
    }
  }
}
```

## Complete GitHub Actions Examples

### Single Scenario Test

```yaml
name: Test Payment Flow

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      
      - name: Install Esure CLI
        working-directory: ./esure-cli
        run: |
          npm ci
          npm run build
      
      - name: Run payment scenario
        run: cd esure-cli && node dist/cli.js run xlm-payment
```

### Multiple Scenario Matrix

```yaml
name: Stellar Integration Test Suite

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        scenario:
          - xlm-payment
          - issued-asset-payment
          - missing-trustline
          - insufficient-xlm-balance
          - trustline-limit-exceeded
    steps:
      - uses: actions/checkout@v4
      
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      
      - name: Install Esure CLI
        working-directory: ./esure-cli
        run: |
          npm ci
          npm run build
      
      - name: Run ${{ matrix.scenario }}
        run: cd esure-cli && node dist/cli.js run ${{ matrix.scenario }} --output json
```

### Custom Scenarios Directory

```yaml
name: Custom Stellar Tests

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      
      - name: Install Esure CLI
        working-directory: ./esure-cli
        run: |
          npm ci
          npm run build
      
      - name: Run all custom scenarios
        run: |
          for scenario in tests/stellar/*.yaml; do
            echo "Testing $scenario..."
            (cd esure-cli && node dist/cli.js run "../$scenario" --output json) || exit 1
          done
```

### With Test Reporting

```yaml
name: Stellar Tests with Reporting

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      
      - name: Install Esure CLI
        working-directory: ./esure-cli
        run: |
          npm ci
          npm run build
      
      - name: Run scenarios and capture results
        working-directory: ./esure-cli
        run: |
          node dist/cli.js run xlm-payment --output json > ../payment-result.json
          node dist/cli.js run missing-trustline --output json > ../trustline-result.json
      
      - name: Upload test results
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: stellar-test-results
          path: |
            *-result.json
```

## Offline Report Validation in CI

Use `report validate` to verify exported single-run JSON reports against the
maintained v1 run-report contract (`run-report-v1.json`) completely offline—no
Stellar Testnet requests, no Friendbot calls, and no scenario execution.

The validator enforces the Testnet-only product scope (`"network": "testnet"`),
requires a `.json` file extension, and rejects files larger than 5 MiB
(`5242880` bytes) before parsing.

> [!NOTE]
> `report validate` validates single-run JSON reports produced by
> `run <target> --report-file <path>`, `run <target> --output json`, or backend
> report exports. Suite summary files from `run-suite --report-file` and
> pre-execution error envelopes (`{"status":"error",...}`) do not match the
> single-run v1 report schema and are rejected with exit code `1`.

### Copyable Validation Commands

Run from the repository root after building `esure-cli`:

```bash
# Human-readable validation of a single exported report
(cd esure-cli && node dist/cli.js report validate ../reports/xlm-payment-report.json)

# Machine-readable JSON validation output
(cd esure-cli && node dist/cli.js report validate ../reports/xlm-payment-report.json --output json)

# Validate every exported JSON report in an artifacts directory
shopt -s nullglob
reports=(reports/*.json)
if [ ${#reports[@]} -eq 0 ]; then
  echo "No exported JSON reports found in reports/" >&2
  exit 1
fi
for report in "${reports[@]}"; do
  echo "Validating $report..."
  (cd esure-cli && node dist/cli.js report validate "../$report" --output json) || exit 1
done
```

### Report Validation Exit Behavior

| Outcome | Exit code | Stream | Output |
| --- | --- | --- | --- |
| Valid report (human mode) | `0` | `stdout` | `✓ Report is valid` |
| Valid report (`--output json`) | `0` | `stdout` | `{"valid": true, "reportId": "...", "scenarioId": "...", "status": "..."}` |
| Missing/unreadable file, non-`.json` extension, > 5 MiB, malformed JSON, or schema/timestamp error | `1` | `stderr` | `Error: ...` with schema issue paths when applicable |

A schema-valid report whose `"status"` is `"failed"` still exits `0` from
`report validate` because the artifact structure itself is valid. If your CI
gate must also fail on failed scenario runs, inspect `.status` from the
`--output json` output or preserve the exit code of `node dist/cli.js run`.

### Export, Validate Offline, and Upload Artifacts (GitHub Actions)

This workflow exports a Testnet run report with `--report-file`, validates the
exported artifact offline, and always uploads both the report and validation
output for inspection:

```yaml
name: Stellar Report Export and Offline Validation

on: [push, pull_request]

permissions:
  contents: read

jobs:
  run-and-validate-report:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 20

      - name: Install and build Esure CLI
        run: |
          (cd esure-backend && npm ci --no-workspaces)
          (cd esure-cli && npm ci --no-workspaces && npm run build)

      - name: Run Testnet scenario and export report
        id: run-scenario
        continue-on-error: true
        run: |
          mkdir -p reports
          (cd esure-cli && node dist/cli.js run xlm-payment \
            --report-file ../reports/xlm-payment-report.json \
            --overwrite)

      - name: Validate exported report offline
        if: always() && hashFiles('reports/xlm-payment-report.json') != ''
        run: |
          (cd esure-cli && node dist/cli.js report validate \
            ../reports/xlm-payment-report.json \
            --output json > ../reports/xlm-payment-validation.json)

      - name: Upload report and validation artifacts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: stellar-testnet-reports
          path: reports/*.json
          retention-days: 7
          if-no-files-found: warn

      - name: Enforce scenario run status
        if: steps.run-scenario.outcome != 'success'
        run: exit 1
```

#### Offline-Only Artifact Validation Job

When validating archived or previously downloaded report artifacts in a job
without Stellar Testnet network access:

```yaml
  validate-archived-reports:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 20

      - name: Install and build Esure CLI
        run: |
          (cd esure-backend && npm ci --no-workspaces)
          (cd esure-cli && npm ci --no-workspaces && npm run build)

      - name: Download exported reports
        uses: actions/download-artifact@v4
        with:
          name: stellar-testnet-reports
          path: archived-reports

      - name: Validate archived reports offline
        run: |
          for report in archived-reports/*-report.json; do
            (cd esure-cli && node dist/cli.js report validate "../$report" --output json) || exit 1
          done
```

Artifact handling guidelines:
- Write reports to a dedicated directory (for example `reports/`) and pass `--overwrite` if a reusable runner path may already exist.
- Upload artifacts with `if: always()` and bounded `retention-days` so failing validation outputs remain inspectable.
- Exported reports contain only sanitized Testnet execution metadata—never store secret seeds or Mainnet credentials in report artifacts.

### Sanitized Good and Bad Report Examples

#### Valid (Good) Report Example

Save as `reports/valid-testnet-report.json` (sanitized Testnet-only payload with
placeholder hashes and no secret material):

<!-- example:valid-report -->
```json
{
  "id": "run-ci-001",
  "scenarioId": "xlm-payment",
  "scenarioVersion": 1,
  "scenarioSchemaVersion": 1,
  "scenarioContentHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "network": "testnet",
  "status": "passed",
  "createdAt": "2026-10-16T00:00:00.000Z",
  "completedAt": "2026-10-16T00:00:10.000Z",
  "expiresAt": "2026-10-17T00:00:10.000Z",
  "steps": [
    {
      "id": "send-xlm",
      "type": "payment",
      "status": "passed",
      "transactionHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "ledger": 12345,
      "feeCharged": "100",
      "message": "Payment confirmed."
    }
  ],
  "assertions": [
    {
      "type": "balanceChangedBy",
      "status": "passed",
      "expected": "5",
      "actual": "5",
      "message": "Balance for recipient/xlm changed by 5."
    }
  ],
  "summary": {
    "stepsPassed": 1,
    "stepsFailed": 0,
    "assertionsPassed": 1,
    "assertionsFailed": 0
  }
}
```

Command and expected output (`exit 0`):

```bash
cd esure-cli && node dist/cli.js report validate ../reports/valid-testnet-report.json --output json
```

<!-- example:valid-report-output -->
```json
{
  "valid": true,
  "reportId": "run-ci-001",
  "scenarioId": "xlm-payment",
  "status": "passed"
}
```

#### Invalid (Bad) Report Example

Save as `reports/invalid-testnet-report.json`. This sanitized example violates
the report schema (`assertions[0].status` must be `"passed"` or `"failed"`, and
`expiresAt` must be a valid ISO-8601 date-time). Non-`"testnet"` `network`
values, unknown properties, non-canonical `feeCharged` strings (such as
`"0100"`), malformed JSON, non-`.json` extensions, and files larger than 5 MiB
are also rejected with exit code `1`:

<!-- example:invalid-report -->
```json
{
  "id": "run-ci-002",
  "scenarioId": "xlm-payment",
  "scenarioVersion": 1,
  "scenarioSchemaVersion": 1,
  "scenarioContentHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "network": "testnet",
  "status": "passed",
  "createdAt": "2026-10-16T00:00:00.000Z",
  "expiresAt": "not-a-date",
  "steps": [
    {
      "id": "send-xlm",
      "type": "payment",
      "status": "passed",
      "message": "Payment confirmed."
    }
  ],
  "assertions": [
    {
      "type": "balanceChangedBy",
      "status": "skipped",
      "expected": "5",
      "actual": "5",
      "message": "Balance check was skipped."
    }
  ],
  "summary": {
    "stepsPassed": 1,
    "stepsFailed": 0,
    "assertionsPassed": 1,
    "assertionsFailed": 0
  }
}
```

Command and expected stderr (`exit 1`):

```bash
cd esure-cli && node dist/cli.js report validate ../reports/invalid-testnet-report.json --output json
```

```text
Error: Run report is invalid.
/assertions/0/status must be equal to one of the allowed values
```

## GitLab CI Example

```yaml
# .gitlab-ci.yml
test-stellar:
  image: node:20
  stage: test
  script:
    - cd esure-cli
    - npm ci
    - npm run build
    - node dist/cli.js run xlm-payment --output json
  artifacts:
    when: always
    reports:
      dotenv: test-results.json
```

## CircleCI Example

```yaml
# .circleci/config.yml
version: 2.1

jobs:
  test-stellar:
    docker:
      - image: cimg/node:20.0
    steps:
      - checkout
      - run:
          name: Install Esure CLI
          command: |
            cd esure-cli
            npm ci
            npm run build
      - run:
          name: Run Stellar tests
          command: cd esure-cli && node dist/cli.js run xlm-payment --output json

workflows:
  test:
    jobs:
      - test-stellar
```

## Idempotency, Replay, and Expiry

The backend accepts an optional `Idempotency-Key` header on `POST /api/v1/runs`.
When a key is supplied, the server records the request body hash alongside the
key on first receipt and uses that record to control how identical or conflicting
repeat requests are handled.

### Replay — same key, same body

If you POST the same `Idempotency-Key` with the same request body a second time,
the server returns the **existing run** immediately without re-executing the
scenario. The response status is `202 Accepted` (identical to a fresh submission)
and the body contains the previously created run metadata. This lets CI jobs POST
unconditionally after a network blip without accidentally running the scenario
twice.

### Conflict — same key, different body

If you POST the same `Idempotency-Key` with a **different** request body (for
example, a different scenario or different parameters), the server rejects the
request with `409 Conflict` and error code `IDEMPOTENCY_CONFLICT`. Change the
key to submit a new run with different parameters.

### Expiry and capacity

Idempotency entries live for **24 hours** from first receipt. After that window
the key is treated as fresh and a new run is created on the next POST.

The in-process store holds a maximum of **1 000 entries**. When that cap is
reached, new POST requests that supply an `Idempotency-Key` are rejected with
`503 Service Unavailable` and error code `IDEMPOTENCY_CAPACITY`. Requests
without an `Idempotency-Key` are unaffected. Entries expire naturally over time,
so the store drains itself without manual intervention.

### Process-local scope

The idempotency store is held in memory within a single server process. It is
**not shared** across multiple instances. If you run more than one backend
instance behind a load balancer, two requests with the same key may land on
different instances and both execute. Restart the server and all entries are
lost. Plan deployments accordingly: either route requests with the same key to
the same instance, or accept that multi-instance environments do not deduplicate.

### Interaction with run-report expiry

Idempotency entries live for **24 hours**, but run reports are retained for only
**1 hour** by default. If a CI job replays a request more than 1 hour after the
original run, the idempotency layer still recognises the key and returns the
original run metadata (`202` with the run ID). However, fetching the full report
via `GET /api/v1/runs/{id}/report` will fail: `404` when the run record itself
is no longer known (the default `RUN_RETENTION_MS` window has passed), or `409`
when the run record still exists but is somehow not terminal. If your pipeline
needs the report, fetch and persist it within the retention window; do not rely
on a replay to retrieve it later.

### Safe retry with a stable key

Derive a stable UUID from the scenario ID and the UTC date so that re-runs of
the same CI job on the same day replay rather than re-execute, while runs on
different days start fresh:

```bash
#!/usr/bin/env bash
set -euo pipefail

SCENARIO_ID="xlm-payment"
RUN_DATE=$(date -u +%Y-%m-%d)   # e.g. 2026-10-16

# Derive a deterministic UUID-shaped key from scenario + date by slicing the
# SHA-256 digest into RFC 4122 groups. The same input pair always yields the
# same key, so retried submissions replay instead of re-executing.
IDEMPOTENCY_KEY=$(printf '%s:%s' "$SCENARIO_ID" "$RUN_DATE" \
  | sha256sum \
  | awk '{print substr($1,1,8)"-"substr($1,9,4)"-4"substr($1,14,3)"-a"substr($1,18,3)"-"substr($1,21,12)}')

RESPONSE=$(curl --silent --write-out '\n%{http_code}' \
  -X POST "https://testnet.esure.example/api/v1/runs" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: ${IDEMPOTENCY_KEY}" \
  -d "{\"scenarioId\": \"${SCENARIO_ID}\"}")

HTTP_BODY=$(echo "$RESPONSE" | head -n -1)
HTTP_STATUS=$(echo "$RESPONSE" | tail -n 1)

case "$HTTP_STATUS" in
  202)
    echo "✓ Run accepted (new or replayed). Run ID: $(echo "$HTTP_BODY" | jq -r '.id')"
    ;;
  409)
    echo "✗ Idempotency conflict (same key, different body). Change the key to submit new parameters." >&2
    exit 1
    ;;
  503)
    echo "✗ Idempotency store is at capacity. Retry without a key or wait for entries to expire." >&2
    exit 1
    ;;
  *)
    echo "✗ Unexpected status ${HTTP_STATUS}." >&2
    echo "$HTTP_BODY" >&2
    exit 1
    ;;
esac
```

> [!NOTE]
> All examples target Testnet only. Never submit Mainnet credentials or
> scenario payloads to this endpoint.

## Best Practices

### 1. Validate Before Running

```bash
# Validate scenario first
(cd esure-cli && node dist/cli.js validate ./scenario.yaml) || exit 1

# Then run
(cd esure-cli && node dist/cli.js run ./scenario.yaml)
```

### 2. Use Specific Scenario Files

Store integration test scenarios in version control:

```
tests/
  stellar/
    payment-flow.yaml
    trustline-setup.yaml
    error-handling.yaml
```

### 3. Set Explicit Expectations

Design scenarios with clear assertions:

```yaml
assertions:
  - type: balanceEquals
    account: recipient
    asset: xlm
    amount: "100"
  - type: stepSucceeded
    step: payment
  - type: transactionConfirmed
    step: payment
```

### 4. Handle Testnet Rate Limits

Space out runs or use retry logic for Testnet service unavailability:

```yaml
- name: Run with retry
  uses: nick-invision/retry@v2
  with:
    timeout_minutes: 2
    max_attempts: 3
    command: cd esure-cli && node dist/cli.js run ./scenario.yaml
```

### 5. Fail Fast vs Continue

**Fail Fast** (default):
```bash
(cd esure-cli && node dist/cli.js run scenario1.yaml) && \
(cd esure-cli && node dist/cli.js run scenario2.yaml) && \
(cd esure-cli && node dist/cli.js run scenario3.yaml)
```

**Continue on Failure**:
```bash
EXIT_CODE=0
(cd esure-cli && node dist/cli.js run scenario1.yaml) || EXIT_CODE=1
(cd esure-cli && node dist/cli.js run scenario2.yaml) || EXIT_CODE=1
(cd esure-cli && node dist/cli.js run scenario3.yaml) || EXIT_CODE=1
exit $EXIT_CODE
```

## Parsing JSON Output

### Shell Script

```bash
#!/bin/bash

RESULT=$(cd esure-cli && node dist/cli.js run xlm-payment --output json)
STATUS=$(echo "$RESULT" | jq -r '.status')

if [ "$STATUS" = "passed" ]; then
  echo "✓ Payment test passed"
  exit 0
else
  echo "✗ Payment test failed"
  echo "$RESULT" | jq '.summary'
  exit 1
fi
```

### JavaScript

```javascript
import { spawn } from 'child_process';

async function runScenario(scenarioId) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['esure-cli/dist/cli.js', 'run', scenarioId, '--output', 'json'], {
      cwd: process.cwd() // Assumes repo root
    });
    let output = '';
    
    child.stdout.on('data', (data) => {
      output += data.toString();
    });
    
    child.on('close', (code) => {
      try {
        const result = JSON.parse(output);
        if (code === 0) {
          resolve(result);
        } else {
          reject(new Error(`Scenario failed: ${result.status}`));
        }
      } catch (error) {
        reject(error);
      }
    });
  });
}

// Usage
try {
  const result = await runScenario('xlm-payment');
  console.log(`✓ Passed: ${result.summary.assertionsPassed} assertions`);
} catch (error) {
  console.error(`✗ Failed: ${error.message}`);
  process.exit(1);
}
```

## Common Issues

### Friendbot Rate Limiting

**Symptom**: "Friendbot could not be reached" or HTTP 429 errors

**Solution**: 
- Add retry logic with backoff
- Reduce concurrent scenario runs
- Use scenarios that reuse funded accounts where possible

### Network Timeouts

**Symptom**: "Stellar network execution failed"

**Solution**:
- Increase timeout in CI configuration
- Verify Stellar Testnet service status
- Add retry logic

### Validation Failures

**Symptom**: Exit code 1 before execution starts

**Solution**:
- Run `cd esure-cli && node dist/cli.js validate <file>` locally first
- Check scenario schema compliance
- Ensure no Mainnet config, secrets, or URLs in scenarios

## Security Considerations

- Never commit secret seeds to scenario files
- Esure CLI rejects scenarios with secrets or Mainnet config
- Generated Testnet keys are ephemeral and not persisted
- Scenario validation runs before any network access

## Performance

- Average scenario execution: 10-30 seconds
- Funding accounts: ~5-10 seconds
- Transaction submission: ~5 seconds
- Multiple scenarios: Run sequentially or use matrix strategy

## Support

For issues or questions:
- GitHub Issues: https://github.com/Esureorg/Esure/issues
- Documentation: https://github.com/Esureorg/Esure/tree/main/esure-docs

## Report and Comparison Format Compatibility

Esure reports and comparison artifacts follow an additive compatibility policy for Testnet execution outputs:

- **Required report fields:** `id`/`runId`, `scenarioId`, `scenarioVersion`, `status` (`passed` or `failed`), `steps`, `assertions`, and `summary` (`stepsPassed`, `stepsFailed`, `assertionsPassed`, `assertionsFailed`).
- **Optional report fields:** `error` (present on failed runs), `transactionHash`, `ledger`, and `durationMs`. Consumers must ignore unknown additive fields so newer backend/CLI releases remain backward compatible with older parsers.
- **Historical reports & comparison versioning:** Stored or exported JSON reports with `schemaVersion: 1` remain supported for diffing and comparison imports. Comparison artifacts include `formatVersion: 1` alongside baseline and candidate report identifiers without storing Stellar secret seeds or raw XDR.

### Sanitized Comparison Example

```json
{
  "formatVersion": 1,
  "baseline": { "scenarioId": "xlm-payment", "scenarioVersion": 1, "status": "passed" },
  "candidate": { "scenarioId": "xlm-payment", "scenarioVersion": 2, "status": "passed" },
  "regressionDetected": false
}
```
