export const reportFixtureVersion = 1;

export const minimalLegacyReportFixture = {
  id: "run-minimal-legacy",
  scenarioId: "xlm-payment",
  scenarioVersion: 1,
  scenarioSchemaVersion: 1,
  scenarioContentHash: "sha256:legacy",
  network: "testnet" as const,
  status: "passed" as const,
  createdAt: "2026-10-16T00:00:00.000Z",
  completedAt: "2026-10-16T00:00:10.000Z",
  steps: [
    {
      id: "pay",
      type: "payment",
      status: "passed",
      message: "Payment sent.",
      transactionHash: "a".repeat(64),
    },
  ],
  assertions: [
    {
      type: "balanceEquals",
      status: "passed",
      expected: "100.0000000",
      actual: "100.0000000",
      message: "Balance matches.",
    },
  ],
  summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 1, assertionsFailed: 0 },
};

export const completeAdditiveReportFixture = {
  id: "run-complete-additive",
  scenarioId: "xlm-payment",
  scenarioVersion: 1,
  scenarioSchemaVersion: 1,
  scenarioContentHash: "sha256:additive",
  network: "testnet" as const,
  status: "passed" as const,
  createdAt: "2026-10-16T00:00:00.000Z",
  completedAt: "2026-10-16T00:00:15.000Z",
  steps: [
    {
      id: "pay",
      type: "payment",
      status: "passed",
      message: "Payment sent.",
      transactionHash: "b".repeat(64),
      startedAt: "2026-10-16T00:00:00.000Z",
      completedAt: "2026-10-16T00:00:05.000Z",
      durationMs: 5000,
      feeCharged: "1000000",
      subject: { type: "account", id: "GB...AAA" },
    },
  ],
  assertions: [
    {
      type: "balanceEquals",
      status: "passed",
      expected: "100.0000000",
      actual: "100.0000000",
      message: "Balance matches.",
      subjectRef: "bal-1",
    },
  ],
  summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 1, assertionsFailed: 0 },
};
