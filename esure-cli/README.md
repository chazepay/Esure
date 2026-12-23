# ESURE CLI

Command-line interface for running Stellar Testnet scenario tests.

## Installation

```bash
cd esure-cli
npm ci
npm run build
```

The CLI is not published to npm yet. The commands below use the built entry
point directly so they work from this repository checkout.

## Usage

### List bundled scenarios

```bash
node ./dist/cli.js list
```

### Validate a scenario file

```bash
node ./dist/cli.js validate ./my-scenario.yaml
node ./dist/cli.js validate ./my-scenario.json
```

### Validate an archived JSON report offline

```bash
node ./dist/cli.js report validate ./run-report.json
node ./dist/cli.js report validate ./run-report.json --output json
```

For complete CI workflow examples, exit behavior, artifact handling, and
sanitized good/bad report payloads, see the
[Offline Report Validation in CI](../esure-docs/CI_INTEGRATION.md#offline-report-validation-in-ci)
guide.

### Validate scenario input from a PowerShell pipeline

The CLI can validate JSON or YAML piped through standard input. `--format`
specifies the input syntax; `--output json` independently selects the CLI
response format. Stdin definitions use the same 16 KiB bound and validation
rules as other scenario definitions.

PowerShell reads the file as UTF-8, and `$OutputEncoding` tells PowerShell how
to encode text sent to native programs. The example below captures and
propagates the CLI exit code (`0` for valid input, `1` for invalid input).

Run these commands from the `esure-cli` directory.

**Run from source** (uses the installed `tsx` development dependency):

```powershell
$previousOutputEncoding = $OutputEncoding
try {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    Get-Content -Raw -Encoding UTF8 .\my-scenario.yaml |
        .\node_modules\.bin\tsx.cmd .\src\cli.ts validate --stdin --format yaml
    $validationExitCode = $LASTEXITCODE
}
finally {
    $OutputEncoding = $previousOutputEncoding
}
if ($validationExitCode -ne 0) { exit $validationExitCode }
```

**Run the compiled CLI entry point** (build it first, then run from `esure-cli`).
The `tsx` loader resolves the backend's TypeScript source imports used by the CLI:

```powershell
$previousOutputEncoding = $OutputEncoding
try {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    Get-Content -Raw -Encoding UTF8 .\my-scenario.yaml |
        node --import tsx .\dist\cli.js validate --stdin --format yaml
    $validationExitCode = $LASTEXITCODE
}
finally {
    $OutputEncoding = $previousOutputEncoding
}
if ($validationExitCode -ne 0) { exit $validationExitCode }
```

Use `--format json` for JSON input. Standard input is supported for validation;
running a scenario still takes a bundled scenario ID or a file path.

### Run a bundled scenario

```bash
node ./dist/cli.js run xlm-payment
node ./dist/cli.js run issued-asset-payment
```

### Run a scenario from file

```bash
node ./dist/cli.js run ./my-scenario.yaml
node ./dist/cli.js run ./my-scenario.json
```

### JSON output

```bash
node ./dist/cli.js list --output json
node ./dist/cli.js validate ./my-scenario.yaml --output json
node ./dist/cli.js run xlm-payment --output json
```

## Common Workflows

The examples below assume the CLI has been built as described in
[Installation](#installation), and commands are run from the `esure-cli`
directory.
Each run executes against Stellar Testnet and may create temporary Testnet
accounts. If running from the repository root instead, prefix the CLI path
with `./esure-cli/`.

### Run every bundled scenario in sequence

Use this in a scheduled or manual Testnet sweep when you want every bundled
scenario attempted, even if an earlier one fails. `jq` reads the bundled IDs
from the CLI, and the loop returns a failing exit code if any run fails.

```bash
set -euo pipefail
scenario_ids=$(
  node ./dist/cli.js list --output json \
    | jq -r '.scenarios[].id'
) || exit 1
failures=""

while IFS= read -r scenario; do
  [ -n "$scenario" ] || continue
  if node ./dist/cli.js run "$scenario"; then
    printf 'PASS %s\n' "$scenario"
  else
    status=$?
    printf 'FAIL %s (exit %s)\n' "$scenario" "$status" >&2
    failures="${failures}${failures:+, }${scenario}"
  fi
done <<EOF
$scenario_ids
EOF

if [ -n "$failures" ]; then
  printf 'Failed scenarios: %s\n' "$failures" >&2
  exit 1
fi
```

Some bundled scenarios intentionally test rejected operations. Check their
reports when interpreting a nonzero exit status; the CLI returns failure when
an execution step fails, even if that failure is the behavior the scenario
tests.

### Extract transaction hashes from JSON

Use machine-readable output when a later script needs transaction hashes.
`--output json` sends the run report to standard output; `jq` prints only hashes
that are present in successful step results.

```bash
set -o pipefail
node ./dist/cli.js run xlm-payment --output json \
  | jq -r '.steps[]?.transactionHash // empty'
```

### Fail CI when a scenario fails

Use the CLI's exit status directly in a CI step. It returns `1` when a run
fails, an assertion fails, or execution errors, so the job fails without
parsing human-readable output.

```bash
node ./dist/cli.js run-suite xlm-payment issued-asset-payment path-payment
```

To keep going after a failed scenario and report the rest of the suite, omit
`--fail-fast` (as above). Add `--fail-fast` to stop on the first failure.

### Save a timestamped JSON report

Use `--report-file` to retain a structured report as a CI artifact or local
diagnostic. The timestamp avoids overwriting prior runs; reports contain
execution results, so store them according to your project's artifact policy.

```bash
mkdir -p reports
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
report_path="reports/${timestamp}-issued-asset-payment.json"
node ./dist/cli.js run issued-asset-payment \
  --report-file "$report_path"
node ./dist/cli.js report validate "$report_path" --output json
```

### Validate staged custom scenarios before committing

Use this as `.git/hooks/pre-commit` in a repository that keeps custom scenario
files under `custom-scenarios/`. It validates staged additions and modifications
and blocks the commit if any scenario is invalid. Build the CLI before using the
hook.

```bash
#!/usr/bin/env bash
set -euo pipefail

files=$(git diff --cached --name-only --diff-filter=ACMR -- \
  'custom-scenarios/*.yaml' \
  'custom-scenarios/*.yml' \
  'custom-scenarios/*.json')

if [ -z "$files" ]; then
  exit 0
fi

while IFS= read -r file; do
  [ -n "$file" ] || continue
  printf 'Validating %s\n' "$file"
  node ./esure-cli/dist/cli.js validate "$file"
done <<EOF
$files
EOF
```

## CI Integration

The CLI returns proper exit codes for use in CI pipelines.

### Exit code contract

These codes are stable across commands. Scripts can rely on them.

| Code | Meaning | Commands |
| --- | --- | --- |
| `0` | Success: input valid, run passed, reports equal, or help/version shown | all |
| `1` | Failure: invalid input or arguments, failed step or assertion, network/execution error, or run timeout | all |
| `2` | Reports differ (both reports were valid) | `report compare` |
| `130` | Interrupted by SIGINT | `run`, `run-suite` |
| `143` | Terminated by SIGTERM | `run`, `run-suite` |

With `--output json`, argument errors are written to `stderr` as
`{"error": {"code": "INVALID_ARGUMENT", "message": "..."}}` and still exit `1`.
Command results stay on `stdout`, so a nonzero exit never mixes error text into
the JSON result.

### GitHub Actions Example

```yaml
name: Test Stellar Integration

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Install ESURE CLI
        run: |
          cd esure-cli
          npm ci
          npm run build
      - name: Run Stellar tests
        run: node ./dist/cli.js run xlm-payment --output json
```

## Security

ESURE CLI is restricted to Stellar Testnet only. It rejects:

- Mainnet network configurations
- Secret seeds in scenario files
- URLs and arbitrary scripts
- Raw XDR or transaction envelopes
- Unsafe scenario properties

Generated Testnet secrets remain ephemeral and are never persisted.

## Commands

### `esure list`

Lists all bundled scenarios available in ESURE.

**Options:**

- `--search <term>`: Filter by ID, name, or description (case-insensitive)
- `--sort id`: Sort by scenario ID
- `--output json`: Output a stable JSON envelope containing `filters` (`search` and `sort`) and `scenarios`, sorted by ID

For example, `esure list --search payment --output json` reports the trimmed search term and ID sort in `filters`, alongside the matching scenario records.

### `esure validate <file>`

Validates a scenario file without executing it.

**Arguments:**

- `<file>`: Path to .json, .yaml, or .yml scenario file

**Options:**

- `--output json`: Output validation result in JSON format
- `--stdin --format <json|yaml>`: Read bounded scenario input from standard input

**Exit codes:**

- `0`: Valid scenario
- `1`: Invalid scenario or validation error

### `esure report validate <file>`

Validates an archived JSON run report against the backend's maintained
Testnet-only report contract without network access or scenario execution.
Only `.json` files are accepted, and files larger than 5 MiB (`5242880` bytes)
are rejected before parsing.

**Options:**
- `--output json`: Output the validation result (`{"valid": true, "reportId": "...", "scenarioId": "...", "status": "..."}`) in JSON format

**Exit codes:**
- `0`: Valid report (including schema-valid reports whose `"status"` is `"failed"`)
- `1`: Invalid, unreadable, unsupported, malformed, or oversized report (error details written to `stderr`)

See [Offline Report Validation in CI](../esure-docs/CI_INTEGRATION.md#offline-report-validation-in-ci)
for copyable CI pipelines, artifact handling, and sanitized good/bad examples.

### `esure run <target>`

Executes a scenario on Stellar Testnet.

**Arguments:**

- `<target>`: Bundled scenario ID (e.g., `xlm-payment`) or path to scenario file

**Options:**
- `--output, -o json`: Output execution report in JSON format
- `--timeout-ms <ms>`: Overall run timeout in milliseconds (default: 120000)
- `--report-file <path>`: Write a JSON run report artifact
- `--junit <path>`: Write a JUnit XML artifact (alias: `--junit-file <path>`)
- `--overwrite`: Allow overwriting existing report or JUnit artifact files
- `--ascii`: Use ASCII status markers (PASS/FAIL) instead of Unicode glyphs

**Exit codes:**

- `0`: All steps and assertions passed
- `1`: One or more steps or assertions failed, execution error, or run timeout
- `130`: Interrupted by SIGINT
- `143`: Terminated by SIGTERM

When `--output json` is requested, argument errors and cancellation responses are emitted to `stderr` in a structured JSON error envelope (`{"error": {"code": "...", "message": "..."}}`).

### `esure run-suite <id|file> [<id|file>...]`

Runs multiple scenarios sequentially. Targets can be bundled scenario IDs or paths to local scenario files (`.json`, `.yaml`, `.yml`). All targets are resolved and validated before any network execution starts; a target that fails validation aborts the suite with a machine-readable error (`code: "VALIDATION_FAILED"`) listing each failing target. The suite is capped at 50 scenarios per invocation.

**Arguments:**
- `<id|file>...`: Bundled scenario IDs and/or scenario file paths, executed in the order given

**Options:**
- `--fail-fast`: Stop after first failure
- `--output json`: Output in JSON format
- `--report-file <path>`: Write a JSON suite report artifact
- `--junit <path>`: Write a JUnit XML artifact (alias: `--junit-file <path>`)
- `--overwrite`: Allow overwriting existing report or JUnit artifact files

**JSON output** includes planned versus executed counts and explicit `skipped` records for scenarios not run due to `--fail-fast`:

```json
{
  "status": "failed",
  "planned": 3,
  "executed": 2,
  "total": 3,
  "passed": 1,
  "failed": 1,
  "skipped": 1,
  "scenarios": [
    { "scenarioId": "a", "status": "passed", "summary": { ... } },
    { "scenarioId": "b", "status": "failed", "summary": { ... } },
    { "scenarioId": "c", "status": "skipped" }
  ]
}
```

JUnit XML output represents unexecuted scenarios as `<testcase ...><skipped/></testcase>` so CI systems report them as skipped rather than missing. See [JUnit XML Output](../esure-docs/CI_INTEGRATION.md#junit-xml-output) for full element mapping, duration semantics, sanitized examples, and CI consumer differences.

**Examples:**

```bash
# Bundled IDs only
esure run-suite xlm-payment issued-asset-payment path-payment

# Local file targets with a JUnit artifact
esure run-suite ./suite/a.yaml ./suite/b.json --junit results.xml

# Mixed bundled IDs and files
esure run-suite xlm-payment ./custom/checks.yaml --fail-fast
```

---

### `esure completions <shell>`

Generate shell command completions for Bash, Zsh, Fish, or PowerShell.

**Arguments:**
- `<shell>`: `bash`, `zsh`, `fish`, or `powershell`

**Examples:**

```bash
# Bash completion
esure completions bash > /etc/bash_completion.d/esure
# or source in your shell:
source <(esure completions bash)

# Zsh completion
esure completions zsh > /usr/local/share/zsh/site-functions/_esure
# or source in your shell:
source <(esure completions zsh)

# Fish completion
esure completions fish > ~/.config/fish/completions/esure.fish
# or source in the current session:
esure completions fish | source

# PowerShell completion (Windows)
# Add to $PROFILE for permanent effect:
esure completions powershell | Out-File -Encoding UTF8 "$HOME\Documents\PowerShell\esure_completions.ps1"
. "$HOME\Documents\PowerShell\esure_completions.ps1"
# or load for the current session only:
esure completions powershell | Invoke-Expression
```

PowerShell completion is bounded to bundled scenario IDs and the CLI command
surface. To remove a permanent profile completion, remove the generated
`.ps1` line and block from `$PROFILE`, then start a new PowerShell session:

```powershell
Remove-Item "$HOME\Documents\PowerShell\esure_completions.ps1" -ErrorAction SilentlyContinue
```

Also remove the corresponding `. "$HOME\Documents\PowerShell\esure_completions.ps1"`
line from `$PROFILE` if it was added manually.

PowerShell completion uses `Register-ArgumentCompleter` with native command support. All command names and option flags are single-quoted so names containing hyphens (e.g. `--fail-fast`, `--report-file`) work correctly without word-splitting. File path completion for `run`, `validate`, and `init` automatically quotes paths that contain spaces.

Completion snapshots for all four shells are stored in `snapshots/` and can be regenerated with:

```bash
npm run build
node scripts/generate-completion-snapshot.mjs
```

### `esure doctor`

Diagnose the local installation. Checks for the compiled CLI build artifact,
the backend package, and a supported Node.js version.

```bash
esure doctor
```

Exit code is `0` for pass, `1` for warning, and `2` for failure. With
`--output json`, the result is a stable envelope:

```json
{
  "status": "pass",
  "ok": true,
  "exitCode": 0,
  "checks": [
    { "id": "node", "label": "Node.js >= 20", "status": "pass", "detail": "v20.0.0" },
    { "id": "compiled-cli", "label": "Compiled CLI artifact (dist/cli.js)", "status": "pass" },
    { "id": "backend-package", "label": "@esure/backend package", "status": "pass" }
  ]
}
```

No environment variables or secrets are included. Warnings do not mix human
error text into JSON output.

## Examples

```bash
# List available scenarios
node ./dist/cli.js list

# Validate local scenario
node ./dist/cli.js validate ./tests/trustline-test.yaml

# Run bundled scenario
node ./dist/cli.js run insufficient-xlm-balance

# Run custom scenario with JSON output
node ./dist/cli.js run ./tests/custom.yaml --output json

# CI integration
node ./dist/cli.js run xlm-payment && echo "Tests passed!"
```

## Output Formats

### Human-readable output (default)

```text
Running scenario: XLM payment
ID: xlm-payment (v1)

Steps:
  ✓ fund-accounts: Test accounts funded.
  ✓ send-xlm: Confirmed.
    Tx: abc123...

Assertions:
  ✓ balanceChangedBy: Balance for recipient/xlm changed by 5.

Result: PASSED
  Steps: 2/2 passed
  Assertions: 1/1 passed
```

### JSON output (`--output json`)

```json
{
  "scenarioId": "xlm-payment",
  "scenarioVersion": 1,
  "status": "passed",
  "steps": [...],
  "assertions": [...],
  "summary": {
    "stepsPassed": 2,
    "stepsFailed": 0,
    "assertionsPassed": 1,
    "assertionsFailed": 0
  }
}
```

### JUnit XML output (`--junit <path>`)

Both `run` and `run-suite` can emit a JUnit XML artifact via `--junit <path>` (alias `--junit-file <path>`), independent of console `--output` mode. Each scenario maps to one `<testsuite>`, each step and assertion maps to one `<testcase>` with fixed `time="0"`, failed steps and assertions emit `<failure>`, execution-level errors emit a synthetic `<error type="ExecutionError">`, and `--fail-fast` unexecuted scenarios emit `<skipped/>`.

See the [CI Integration Guide — JUnit XML Output](../esure-docs/CI_INTEGRATION.md#junit-xml-output) for the full element mapping table, duration semantics, sanitized XML examples, and CI consumer differences (GitHub Actions, GitLab CI, Jenkins, CircleCI, and Azure Pipelines).

## Development

```bash
# Run in development mode
npm run dev -- list

# Run tests
npm test

# Type check
npm run typecheck

# Build
npm run build
```
