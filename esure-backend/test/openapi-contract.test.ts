import Ajv from "ajv";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LedgerExecution, LedgerGateway, Scenario } from "../src/domain.js";
import type { AppConfig } from "../src/config.js";
import { buildApp, type AppInstance } from "../src/app.js";
import { openApiDocument } from "../src/openapi.js";
import { completeScenario } from "./fixtures.js";

const config: AppConfig = {
  host: "127.0.0.1",
  port: 3001,
  logLevel: "silent",
  horizonUrl: "https://horizon-testnet.stellar.org",
  friendbotUrl: "https://friendbot.stellar.org",
  runTimeoutMs: 5_000,
  stepTimeoutMs: 1_000,
  shutdownTimeoutMs: 30_000,
  maxConcurrentRuns: 5,
  metricsEnabled: false,
  maxConcurrentFriendbotRequests: 5,
  maxStoredRuns: 500,
  runRetentionMs: 60_000,
  rateLimitMax: 1_000,
  runRateLimitMax: 500,
  rateLimitWindowMs: 60_000,
  bodyLimitBytes: 16_384,
  persistenceMode: "disabled",
  runPersistenceEnabled: false,
  databasePoolMax: 5,
  databaseConnectionTimeoutMs: 5_000,
  databaseQueryTimeoutMs: 5_000,
  databaseIdleTimeoutMs: 10_000,
  idempotencyMaxEntries: 1_000,
  idempotencyRetentionMs: 86_400_000,
};

const ledger: LedgerGateway = {
  execute: vi.fn(async (_scenario: Scenario): Promise<LedgerExecution> => ({
    steps: [{ id: "pay", type: "payment", status: "passed", message: "ok" }],
    assertions: [{ type: "stepSucceeded", status: "passed", expected: true, actual: true, message: "ok" }],
  })),
};

const apps: AppInstance[] = [];

function createApp(): AppInstance {
  const app = buildApp({ config, ledger });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.clearAllMocks();
});

describe("OpenAPI Contract Validation", () => {
  const ajv = new Ajv({ strict: false });
  const spec = openApiDocument();

  it("publishes the documented scenario endpoints and canonical schema components", () => {
    expect(spec.openapi).toBe("3.1.0");
    for (const path of [
      "/health",
      "/ready",
      "/api/v1/scenarios",
      "/api/v1/scenarios/{scenarioId}",
      "/api/v1/schemas/scenario-v1.json",
      "/api/v1/schemas/run-report-v1.json",
      "/api/v1/scenarios/validate",
      "/api/v1/runs",
      "/api/v1/runs/definitions",
      "/api/v1/runs/{runId}",
      "/api/v1/runs/{runId}/report",
    ]) {
      expect(spec.paths).toHaveProperty(path);
    }
    expect(spec.components.schemas).toHaveProperty("ScenarioV1");
    expect(spec.components.schemas).toHaveProperty("RunReportV1");
    expect(spec.components.schemas).toHaveProperty("CataloguedRunRequest");
  });

  it("embeds the issuer-control operations and authorization assertion in the scenario schema", () => {
    const schema = spec.components.schemas.ScenarioV1;
    // The schema is a live object — traverse it rather than stringifying to avoid
    // const-type-erasure issues with JSON.stringify on TypeScript const assertions.
    const schemaStr = JSON.stringify(schema, (_key, value) => {
      // Stringify each const discriminator as a plain string so .toContain works.
      if (value && typeof value === "object" && "const" in value) return { const: value.const };
      return value as unknown;
    });
    for (const operation of ["pathPaymentStrictReceive", "pathPaymentStrictSend", "manageSellOffer", "setIssuerFlags", "setTrustlineAuthorization", "clawback"]) {
      expect(schemaStr).toContain(operation);
    }
    expect(schemaStr).toContain("trustlineAuthorized");
  });

  it("returns a catalogue whose items satisfy the run-report-free summary contract", async () => {
    const app = createApp();
    const response = await app.inject({ method: "GET", url: "/api/v1/scenarios" });
    expect(response.statusCode).toBe(200);
    const data = response.json();
    expect(Array.isArray(data.items)).toBe(true);
    expect(data.items.length).toBeGreaterThan(0);
    for (const item of data.items) {
      expect(typeof item.id).toBe("string");
      expect(typeof item.version).toBe("number");
      expect(item.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(Array.isArray(item.categories)).toBe(true);
    }
    expect(ajv.validate({ type: "object", required: ["items"], properties: { items: { type: "array" } } }, data)).toBe(true);
  });

  it("validates an inline scenario through the documented validate endpoint", async () => {
    const app = createApp();
    const valid = await app.inject({ method: "POST", url: "/api/v1/scenarios/validate", payload: completeScenario() });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toMatchObject({ valid: true, scenarioId: "complete-scenario", schemaVersion: 1 });
    expect(valid.json().contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);

      expect(data.id).toBe(runId);
      expect(["requested", "validating", "running", "passed", "failed"]).toContain(data.status);
    });

    it("should return 404 for missing run", async () => {
      const result = await app.inject({
        method: "GET",
        url: "/api/v1/runs/00000000-0000-4000-8000-000000000001",
      });

      expect(result.statusCode).toBe(404);
    });
  });

  it("creates, reads, and downloads a run matching the documented response contract", async () => {
    const app = createApp();
    const created = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment", inputs: {} } });
    expect(created.statusCode).toBe(202);
    const runId = created.json().id as string;
    expect(typeof runId).toBe("string");
    expect(typeof created.json().createdAt).toBe("string");

    await vi.waitFor(async () => {
      const current = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}` });
      expect(current.json().status).toBe("passed");
    });

    const read = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}` });
    expect(read.statusCode).toBe(200);
    expect(read.json().id).toBe(runId);

    const report = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}/report` });
    expect(report.statusCode).toBe(200);
    expect(report.headers["content-disposition"]).toContain(`esure-run-${runId}.json`);
    const data = report.json();
    expect(data.scenarioId).toBe("xlm-payment");
    expect(Array.isArray(data.steps)).toBe(true);
    expect(Array.isArray(data.assertions)).toBe(true);
    expect(data.summary).toMatchObject({ stepsPassed: expect.any(Number), stepsFailed: expect.any(Number), assertionsPassed: expect.any(Number), assertionsFailed: expect.any(Number) });
    expect(ajv.validate(spec.components.schemas.RunReportV1, data)).toBe(true);
  });

  it("returns the documented not-found envelope for an unknown run", async () => {
    const app = createApp();
    const response = await app.inject({ method: "GET", url: "/api/v1/runs/00000000-0000-4000-8000-000000000000" });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("RUN_NOT_FOUND");
  });
});
