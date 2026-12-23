import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateJunitXml } from "../src/serializers.js";

const ciDocPath = resolve(__dirname, "../../esure-docs/CI_INTEGRATION.md");
const cliReadmePath = resolve(__dirname, "../README.md");

describe("CI JUnit output documentation contract (#564)", () => {
  it("matches passing and failing sanitized XML examples in esure-docs/CI_INTEGRATION.md", async () => {
    const ciDoc = (await readFile(ciDocPath, "utf-8")).replace(/\r\n/g, "\n");

    const passingXml = generateJunitXml([
      {
        scenarioId: "xlm-payment",
        execution: {
          scenarioId: "xlm-payment",
          scenarioVersion: 1,
          steps: [
            { id: "fund-accounts", type: "fundAccounts", status: "passed", message: "Test accounts funded." },
            { id: "send-xlm", type: "payment", status: "passed", message: "Confirmed." },
          ],
          assertions: [
            {
              type: "balanceChangedBy",
              status: "passed",
              message: "Balance for recipient/xlm changed by 5.",
              expected: "5",
              actual: "5",
            },
          ],
        },
      },
    ]).trim();

    const failingXml = generateJunitXml([
      {
        scenarioId: "xlm-payment",
        execution: {
          scenarioId: "xlm-payment",
          scenarioVersion: 1,
          steps: [
            {
              id: "send-xlm",
              type: "payment",
              status: "failed",
              message: "Transaction submission timed out & failed",
            },
          ],
          assertions: [
            {
              type: "accountExists",
              status: "failed",
              message: "Account does not exist <timeout>",
              expected: true,
              actual: false,
            },
          ],
        },
      },
    ]).trim();

    expect(ciDoc).toContain("```xml\n" + passingXml + "\n```");
    expect(ciDoc).toContain("```xml\n" + failingXml + "\n```");
  });

  it("enforces documented duration semantics (time=\"0\" only on testcase elements)", () => {
    const xml = generateJunitXml([
      {
        scenarioId: "xlm-payment",
        execution: {
          scenarioId: "xlm-payment",
          scenarioVersion: 1,
          steps: [{ id: "send-xlm", type: "payment", status: "passed", message: "Confirmed." }],
          assertions: [
            {
              type: "balanceChangedBy",
              status: "failed",
              message: "Expected 5, got 0.",
              expected: "5",
              actual: "0",
            },
          ],
        },
      },
      {
        scenarioId: "issued-asset-payment",
        error: { message: "Friendbot could not be reached" },
      },
    ]);

    const lines = xml.split("\n");
    const testsuitesLine = lines.find((line) => line.startsWith("<testsuites "))!;
    const testsuiteLines = lines.filter((line) => line.trimStart().startsWith("<testsuite "));
    const testcaseLines = lines.filter((line) => line.trimStart().startsWith("<testcase "));

    expect(testsuitesLine).not.toMatch(/\b(time|timestamp)=/);
    expect(testsuiteLines).toHaveLength(2);
    for (const line of testsuiteLines) {
      expect(line).not.toMatch(/\b(time|timestamp)=/);
    }
    expect(testcaseLines).toHaveLength(3);
    for (const line of testcaseLines) {
      expect(line).toContain('time="0"');
    }
  });

  it("documents suite execution error and --fail-fast skipped example with valid attributes", async () => {
    const ciDoc = (await readFile(ciDocPath, "utf-8")).replace(/\r\n/g, "\n");
    const expectedSuiteXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites name="esure" tests="3" failures="0" errors="1" skipped="1">',
      '  <testsuite name="xlm-payment" tests="1" failures="0" errors="0">',
      '    <testcase classname="xlm-payment" name="step send-xlm: Confirmed." time="0"/>',
      "  </testsuite>",
      '  <testsuite name="issued-asset-payment" tests="1" failures="0" errors="1">',
      '    <testcase classname="issued-asset-payment" name="execution" time="0">',
      '      <error message="Friendbot could not be reached" type="ExecutionError">Friendbot could not be reached</error>',
      "    </testcase>",
      "  </testsuite>",
      '  <testsuite name="path-payment" tests="1" failures="0" errors="0" skipped="1">',
      '    <testcase classname="path-payment" name="execution" time="0"><skipped/></testcase>',
      "  </testsuite>",
      "</testsuites>",
    ].join("\n");

    expect(ciDoc).toContain("```xml\n" + expectedSuiteXml + "\n```");
  });

  it("covers element mapping, consumer differences, duration semantics, and README cross-links", async () => {
    const ciDoc = await readFile(ciDocPath, "utf-8");
    const cliReadme = await readFile(cliReadmePath, "utf-8");

    expect(ciDoc).toContain("## JUnit XML Output");
    expect(ciDoc).toContain("### Element Mapping");
    expect(ciDoc).toContain("### Duration Semantics");
    expect(ciDoc).toContain("### Sanitized Examples");
    expect(ciDoc).toContain("### Common CI Consumer Differences");
    expect(ciDoc).toContain("GitHub Actions");
    expect(ciDoc).toContain("GitLab CI");
    expect(ciDoc).toContain("Jenkins");
    expect(ciDoc).toContain("CircleCI");
    expect(ciDoc).toContain("Azure Pipelines");
    expect(ciDoc).not.toMatch(/S[A-Z2-7]{55}/);

    expect(cliReadme).toContain("../esure-docs/CI_INTEGRATION.md#junit-xml-output");
    expect(cliReadme).toContain("### JUnit XML output (`--junit <path>`)");
  });
});
