import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const cliPath = resolve(__dirname, "../dist/cli.js");
const fixturesDir = resolve(__dirname, "../../esure-shared/fixtures/reports");

const validReport = {
  id: "run-123",
  scenarioId: "xlm-payment",
  scenarioVersion: 1,
  scenarioSchemaVersion: 1,
  scenarioContentHash: "sha256:scenario",
  network: "testnet",
  status: "passed",
  createdAt: "2026-10-16T00:00:00.000Z",
  completedAt: "2026-10-16T00:00:10.000Z",
  expiresAt: "2026-10-17T00:00:10.000Z",
  steps: [{
    id: "payment",
    type: "payment",
    status: "passed",
    message: "Payment confirmed.",
    feeCharged: "100",
  }],
  assertions: [{
    type: "balanceEquals",
    status: "passed",
    expected: "12.3400000",
    actual: "12.3400000",
    message: "Balance matches.",
  }],
  summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 1, assertionsFailed: 0 },
};

async function loadFixture(name: string): Promise<string> {
  return readFile(join(fixturesDir, name), "utf-8");
}

describe("CLI offline report validation (#156)", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "esure-report-validation-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function validateFile(name: string, contents: string, output = "human") {
    const filePath = join(tempDir, name);
    await writeFile(filePath, contents, "utf-8");
    return execFileAsync(process.execPath, [cliPath, "report", "validate", filePath, "--output", output], {
      cwd: tempDir,
    });
  }

  async function validateStdin(contents: string, format: string) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolveResult, reject) => {
      const child = spawn(process.execPath, [cliPath, "report", "validate", "--stdin", "--format", format], { cwd: tempDir });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolveResult({ code: code ?? 1, stdout, stderr }));
      child.stdin.end(contents);
    });
  }

  it("validates a JSON report piped through stdin with machine-readable output", async () => {
    const result = await validateStdin(JSON.stringify(validReport), "json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ valid: true, reportId: "run-123", scenarioId: "xlm-payment", status: "passed" });
  });

  it("reports malformed stdin input as JSON", async () => {
    const result = await validateStdin("{", "json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ valid: false, error: "invalid JSON report input" });
  });

  it("rejects stdin larger than 5 MiB before parsing", async () => {
    const result = await validateStdin(`${JSON.stringify(validReport)}${" ".repeat(5 * 1024 * 1024)}`, "json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error).toContain("exceeds 5242880 bytes");
  });

  it("accepts a valid report offline and preserves decimal-string values", async () => {
    const { stdout } = await validateFile("valid.json", JSON.stringify(validReport), "json");
    expect(JSON.parse(stdout)).toEqual({
      valid: true,
      reportId: "run-123",
      scenarioId: "xlm-payment",
      status: "passed",
    });
    expect(validReport.assertions[0].expected).toBe("12.3400000");
  });

  it("accepts older reports without optional expiry metadata", async () => {
    const { stdout } = await validateFile(
      "without-expiry.json",
      JSON.stringify(Object.fromEntries(Object.entries(validReport).filter(([key]) => key !== "expiresAt"))),
      "json",
    );
    expect(JSON.parse(stdout)).toMatchObject({ valid: true, reportId: "run-123" });
  });

  it("accepts the shared minimal legacy report fixture offline", async () => {
    const contents = await loadFixture("report-minimal-legacy.v1.json");
    const { stdout } = await validateFile("fixture-minimal-legacy.json", contents, "json");
    const parsed = JSON.parse(stdout);
    expect(parsed).toMatchObject({ valid: true });
    expect(typeof parsed.reportId).toBe("string");
    expect(typeof parsed.scenarioId).toBe("string");
  });

  it("accepts the shared complete additive-field report fixture offline", async () => {
    const contents = await loadFixture("report-complete-additive.v1.json");
    const { stdout } = await validateFile("fixture-complete-additive.json", contents, "json");
    const parsed = JSON.parse(stdout);
    expect(parsed).toMatchObject({ valid: true });
    expect(typeof parsed.reportId).toBe("string");
    expect(typeof parsed.scenarioId).toBe("string");
  });

  it.each([
    ["malformed JSON", "{" , "invalid JSON"],
    ["invalid schema", JSON.stringify({ ...validReport, network: "mainnet" }), "/network"],
    ["invalid assertion status", JSON.stringify({
      ...validReport,
      assertions: [{ ...validReport.assertions[0], status: "skipped" }],
    }), "/assertions/0/status"],
    ["invalid expiry timestamp", JSON.stringify({ ...validReport, expiresAt: "not-a-date" }), "/expiresAt"],
  ])("rejects %s with a clear JSON error", async (_label, contents, expectedMessage) => {
    try {
      await validateFile("invalid.json", contents, "json");
      expect.unreachable("invalid report should return exit code 1");
    } catch (error) {
      expect(error).toMatchObject({ code: 1 });
      expect((error as { stderr: string }).stderr).toContain(expectedMessage);
    }
  });

  it("rejects input larger than 5 MiB before parsing", async () => {
    const oversized = `${JSON.stringify(validReport)}${" ".repeat(5 * 1024 * 1024)}`;
    try {
      await validateFile("oversized.json", oversized, "json");
      expect.unreachable("oversized report should return exit code 1");
    } catch (error) {
      expect(error).toMatchObject({ code: 1 });
      expect((error as { stderr: string }).stderr).toContain("exceeds the maximum size");
    }
  });

  it("rejects unsupported file extensions", async () => {
    try {
      await validateFile("report.yaml", JSON.stringify(validReport), "json");
      expect.unreachable("unsupported extension should return exit code 1");
    } catch (error) {
      expect(error).toMatchObject({ code: 1 });
      expect((error as { stderr: string }).stderr).toContain(".json extension");
    }
  });
});
