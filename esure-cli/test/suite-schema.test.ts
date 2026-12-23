/**
 * Regression coverage for issue #3: suite file schema with relative-path entries.
 *
 * Tests verify:
 *  - parseSuiteContent accepts well-formed id and path entries.
 *  - Rejects: missing id/path, both id+path, absolute paths, URL paths,
 *    duplicate ids, duplicate resolved paths, over-sized file, bad schema.
 *  - Relative paths are resolved relative to the suite file directory.
 *  - continueOnFailure defaults to true when absent.
 *  - CLI --suite-file flag pre-validates all entries before any network call.
 *  - CLI reports per-case outcomes and continues on failure by default.
 *  - CLI --fail-fast stops after first failure when using a suite file.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { resolve, join } from "node:path";
import { parseSuiteContent, SuiteValidationError, SUITE_MAX_FILE_BYTES } from "../src/suite-schema.js";
import type { ValidatedScenario } from "@esure/backend/src/domain.js";

// ─── parseSuiteContent unit tests ─────────────────────────────────────────────

const SUITE_DIR = "/project/suites";
const SUITE_FILE = `${SUITE_DIR}/my-suite.yaml`;

function parse(content: string, format: "json" | "yaml" = "yaml") {
  return parseSuiteContent(content, format, SUITE_FILE);
}

describe("parseSuiteContent", () => {
  it("accepts a minimal suite with one id entry", () => {
    const suite = parse(`schemaVersion: 1\nentries:\n  - id: xlm-payment\n`);
    expect(suite.entries).toHaveLength(1);
    expect(suite.entries[0]).toEqual({ kind: "id", id: "xlm-payment", continueOnFailure: true });
  });

  it("accepts a suite with one relative path entry", () => {
    const suite = parse(`schemaVersion: 1\nentries:\n  - path: ./scenario.yaml\n`);
    expect(suite.entries).toHaveLength(1);
    if (suite.entries[0].kind !== "path") throw new Error("expected path entry");
    expect(suite.entries[0].resolvedPath).toBe(resolve(SUITE_DIR, "./scenario.yaml"));
    expect(suite.entries[0].continueOnFailure).toBe(true);
  });

  it("resolves nested relative paths from the suite file directory", () => {
    const suite = parse(`schemaVersion: 1\nentries:\n  - path: ../other/scenario.json\n`);
    if (suite.entries[0].kind !== "path") throw new Error("expected path entry");
    expect(suite.entries[0].resolvedPath).toBe(resolve(SUITE_DIR, "../other/scenario.json"));
  });

  it("honours explicit continueOnFailure: false", () => {
    const suite = parse(`schemaVersion: 1\nentries:\n  - id: xlm-payment\n    continueOnFailure: false\n`);
    expect(suite.entries[0].continueOnFailure).toBe(false);
  });

  it("accepts name and description fields", () => {
    const suite = parse(`schemaVersion: 1\nname: My Suite\ndescription: A test suite\nentries:\n  - id: xlm-payment\n`);
    expect(suite.name).toBe("My Suite");
    expect(suite.description).toBe("A test suite");
  });

  it("accepts mixed id and path entries", () => {
    const suite = parse(
      `schemaVersion: 1\nentries:\n  - id: xlm-payment\n  - path: ./local.yaml\n`,
    );
    expect(suite.entries).toHaveLength(2);
    expect(suite.entries[0].kind).toBe("id");
    expect(suite.entries[1].kind).toBe("path");
  });

  it("rejects an entry with neither id nor path", () => {
    expect(() => parse(`schemaVersion: 1\nentries:\n  - continueOnFailure: true\n`))
      .toThrow(SuiteValidationError);
  });

  it("rejects an entry with both id and path", () => {
    expect(() =>
      parse(`schemaVersion: 1\nentries:\n  - id: xlm-payment\n    path: ./local.yaml\n`),
    ).toThrow(SuiteValidationError);
  });

  it("rejects an absolute path entry", () => {
    const content = `schemaVersion: 1\nentries:\n  - path: /absolute/scenario.yaml\n`;
    expect(() => parse(content)).toThrow(SuiteValidationError);
    try {
      parse(content);
    } catch (err) {
      expect(err instanceof SuiteValidationError && err.issues.some((i) => i.includes("relative"))).toBe(true);
    }
  });

  it("rejects a URL-style path entry", () => {
    const content = `schemaVersion: 1\nentries:\n  - path: https://example.com/scenario.yaml\n`;
    expect(() => parse(content)).toThrow(SuiteValidationError);
    try {
      parse(content);
    } catch (err) {
      expect(err instanceof SuiteValidationError && err.issues.some((i) => i.includes("URL"))).toBe(true);
    }
  });

  it("rejects duplicate id entries", () => {
    const content = `schemaVersion: 1\nentries:\n  - id: xlm-payment\n  - id: xlm-payment\n`;
    expect(() => parse(content)).toThrow(SuiteValidationError);
    try {
      parse(content);
    } catch (err) {
      expect(err instanceof SuiteValidationError && err.issues.some((i) => i.includes("duplicate"))).toBe(true);
    }
  });

  it("rejects duplicate resolved path entries", () => {
    const content = `schemaVersion: 1\nentries:\n  - path: ./scenario.yaml\n  - path: ./scenario.yaml\n`;
    expect(() => parse(content)).toThrow(SuiteValidationError);
    try {
      parse(content);
    } catch (err) {
      expect(err instanceof SuiteValidationError && err.issues.some((i) => i.includes("duplicate"))).toBe(true);
    }
  });

  it("rejects a suite exceeding the byte limit", () => {
    const big = "x".repeat(SUITE_MAX_FILE_BYTES + 1);
    expect(() => parse(`schemaVersion: 1\nentries:\n  - id: ${big}\n`)).toThrow(SuiteValidationError);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseSuiteContent("{", "json", SUITE_FILE)).toThrow(SuiteValidationError);
  });

  it("rejects a suite missing required schemaVersion", () => {
    expect(() => parse(`entries:\n  - id: xlm-payment\n`)).toThrow(SuiteValidationError);
  });

  it("rejects a suite missing entries", () => {
    expect(() => parse(`schemaVersion: 1\n`)).toThrow(SuiteValidationError);
  });
});

// ─── CLI integration tests ────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  find: vi.fn(),
  list: vi.fn(),
  createRegistry: vi.fn(),
  readFile: vi.fn(),
  stat: vi.fn(),
  fsStatSync: vi.fn(),
  fsReaddirSync: vi.fn(),
  gatewayConstructed: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile, stat: mocks.stat }));
vi.mock("node:fs", () => ({
  readdirSync: mocks.fsReaddirSync,
  statSync: mocks.fsStatSync,
  existsSync: vi.fn().mockReturnValue(true),
  readFileSync: vi.fn().mockReturnValue(JSON.stringify({ name: "@esure/cli", version: "0.1.0" })),
}));
vi.mock("@esure/backend/src/scenarios.js", () => ({
  createScenarioRegistry: mocks.createRegistry,
}));
vi.mock("@esure/backend/src/stellar-gateway.js", () => ({
  StellarTestnetGateway: class {
    constructor() { mocks.gatewayConstructed(); }
    execute = mocks.execute;
  },
}));

const baseDefinition = {
  schemaVersion: 1,
  id: "test-scenario",
  version: 1,
  name: "Test scenario",
  description: "A test",
  network: "testnet",
  accounts: [{ id: "alice", generate: true, fund: true }],
  assets: [{ id: "xlm", type: "native" }],
  steps: [],
  assertions: [{ type: "accountExists", account: "alice" }],
};

const baseScenario: ValidatedScenario = { ...baseDefinition, contentHash: "sha256:test" } as ValidatedScenario;

const passedExecution = {
  steps: [{ id: "fund-accounts", type: "fundAccounts", status: "passed", message: "Done." }],
  assertions: [{ type: "accountExists", status: "passed", expected: true, actual: true, message: "Exists." }],
};

const VALID_SUITE_YAML = [
  "schemaVersion: 1",
  "name: Integration suite",
  "entries:",
  "  - id: test-scenario",
].join("\n");

let stdout: string[];
let stderr: string[];
let originalArgv: string[];
let originalExitCode: number | undefined;

async function invokeCli(...args: string[]): Promise<number | undefined> {
  process.argv = ["node", "cli.ts", ...args];
  vi.resetModules();
  await import("../src/cli.js");
  const start = Date.now();
  while (process.exitCode === undefined && Date.now() - start < 5000) {
    await new Promise<void>((r) => setImmediate(r));
  }
  return process.exitCode;
}

describe("CLI run-suite --suite-file", () => {
  beforeEach(() => {
    stdout = [];
    stderr = [];
    originalArgv = process.argv;
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation((...v: unknown[]) => void stdout.push(v.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...v: unknown[]) => void stderr.push(v.join(" ")));
    mocks.list.mockReturnValue([{ id: "test-scenario", version: 1, name: "Test scenario", description: "A test" }]);
    mocks.find.mockImplementation((id: string) => id === "test-scenario" ? structuredClone(baseScenario) : undefined);
    mocks.createRegistry.mockReturnValue({ list: mocks.list, find: mocks.find });
    mocks.execute.mockResolvedValue(passedExecution);
    mocks.readFile.mockReset();
    mocks.stat.mockResolvedValue({ size: 100 });
    mocks.fsStatSync.mockReturnValue({ size: 1 });
    mocks.fsReaddirSync.mockReturnValue([]);
    mocks.gatewayConstructed.mockClear();
    mocks.execute.mockClear();
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it("runs a valid suite file with one bundled id entry and returns 0", async () => {
    // First readFile call → suite file; subsequent calls → scenario loader
    mocks.readFile.mockResolvedValueOnce(VALID_SUITE_YAML);
    expect(await invokeCli("run-suite", "--suite-file", "./my-suite.yaml", "--output", "json")).toBe(0);
    const result = JSON.parse(stdout.join("\n"));
    expect(result.status).toBe("passed");
    expect(result.total).toBe(1);
    expect(result.passed).toBe(1);
  });

  it("pre-validates all entries and reports unknown bundled IDs without executing", async () => {
    const badSuite = "schemaVersion: 1\nentries:\n  - id: nonexistent-scenario\n";
    mocks.readFile.mockResolvedValueOnce(badSuite);
    expect(await invokeCli("run-suite", "--suite-file", "./bad-suite.yaml", "--output", "json")).toBe(1);
    expect(mocks.execute).not.toHaveBeenCalled();
    const err = JSON.parse(stderr.join("\n"));
    expect(err.error.code).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(err)).toContain("nonexistent-scenario");
  });

  it("reports a schema error when the suite file is invalid YAML structure", async () => {
    mocks.readFile.mockResolvedValueOnce("schemaVersion: 1\n# missing entries\n");
    expect(await invokeCli("run-suite", "--suite-file", "./broken.yaml", "--output", "json")).toBe(1);
    expect(mocks.execute).not.toHaveBeenCalled();
    const err = JSON.parse(stderr.join("\n"));
    expect(err.error.code).toBe("SUITE_INVALID");
  });

  it("reports a file-not-found error when the suite file is missing", async () => {
    mocks.readFile.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    expect(await invokeCli("run-suite", "--suite-file", "./missing.yaml", "--output", "json")).toBe(1);
    const err = JSON.parse(stderr.join("\n"));
    expect(err.error.message).toBeTruthy();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("rejects --suite-file combined with positional IDs", async () => {
    expect(await invokeCli("run-suite", "--suite-file", "./my-suite.yaml", "some-id", "--output", "json")).toBe(1);
    expect(mocks.execute).not.toHaveBeenCalled();
    const err = JSON.parse(stderr.join("\n"));
    expect(err.error.code).toBe("INVALID_ARGUMENT");
    expect(err.error.message).toContain("Cannot specify both");
  });

  it("continues running remaining scenarios after a failure (default continue policy)", async () => {
    const scenario2: ValidatedScenario = { ...baseScenario, id: "test-scenario-2" } as ValidatedScenario;
    mocks.find.mockImplementation((id: string) => {
      if (id === "test-scenario") return structuredClone(baseScenario);
      if (id === "test-scenario-2") return structuredClone(scenario2);
      return undefined;
    });
    const twoEntrySuite = "schemaVersion: 1\nentries:\n  - id: test-scenario\n  - id: test-scenario-2\n";
    mocks.readFile.mockResolvedValueOnce(twoEntrySuite);
    mocks.execute
      .mockResolvedValueOnce({
        steps: [{ id: "s1", type: "payment", status: "failed", message: "fail" }],
        assertions: [],
      })
      .mockResolvedValueOnce(passedExecution);
    expect(await invokeCli("run-suite", "--suite-file", "./two.yaml", "--output", "json")).toBe(1);
    // Both scenarios ran
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    const result = JSON.parse(stdout.join("\n"));
    expect(result.failed).toBe(1);
    expect(result.passed).toBe(1);
  });

  it("stops after first failure with --fail-fast", async () => {
    const scenario2: ValidatedScenario = { ...baseScenario, id: "test-scenario-2" } as ValidatedScenario;
    mocks.find.mockImplementation((id: string) => {
      if (id === "test-scenario") return structuredClone(baseScenario);
      if (id === "test-scenario-2") return structuredClone(scenario2);
      return undefined;
    });
    const twoEntrySuite = "schemaVersion: 1\nentries:\n  - id: test-scenario\n  - id: test-scenario-2\n";
    mocks.readFile.mockResolvedValueOnce(twoEntrySuite);
    mocks.execute.mockResolvedValueOnce({
      steps: [{ id: "s1", type: "payment", status: "failed", message: "fail" }],
      assertions: [],
    });
    expect(
      await invokeCli("run-suite", "--suite-file", "./two.yaml", "--fail-fast", "--output", "json"),
    ).toBe(1);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const result = JSON.parse(stdout.join("\n"));
    expect(result.skipped).toBe(1);
  });
});
