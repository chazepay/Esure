import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../..");

describe("CI workflow and docs regressions (#560, #562, #566, #568)", () => {
  it("pins explicit Node versions and caches npm dependencies for backend, frontend, and cli jobs", () => {
    const ciYml = readFileSync(resolve(repoRoot, ".github/workflows/ci.yml"), "utf8");
    const setupNodeMatches = ciYml.match(/uses:\s*actions\/setup-node@v4/g) ?? [];
    const nodeVersionMatches = ciYml.match(/node-version:\s*(?:\$\{\{\s*matrix\.node-version\s*\}\}|22)/g) ?? [];

    expect(setupNodeMatches).toHaveLength(4);
    expect(nodeVersionMatches).toHaveLength(4);
    expect(ciYml).toContain("cache-dependency-path: esure-backend/package-lock.json");
    expect(ciYml).toContain("cache-dependency-path: esure-frontend/package-lock.json");
    expect(ciYml).toContain("cache-dependency-path: esure-cli/package-lock.json");
    expect(existsSync(resolve(repoRoot, "esure-cli/package-lock.json"))).toBe(true);
  });

  it("documents the frontend API proxy route, allowlists, and credential handling", () => {
    const archDoc = readFileSync(resolve(repoRoot, "esure-docs/ARCHITECTURE.md"), "utf8");

    expect(archDoc).toContain("## Frontend API proxy");
    expect(archDoc).toContain("PROXY_ROUTE_DENIED");
    expect(archDoc).toContain("BACKEND_UNAVAILABLE");
    expect(archDoc).toContain("accept: application/json");
    expect(archDoc).toContain("content-disposition");
    expect(archDoc).toContain("/api/v1/runs/{runId}/report");
    expect(archDoc).toContain("esure-frontend/src/lib/api.test.ts");
  });

  it("documents exact-version scenario lookup, cursor pagination, execution, and error responses", () => {
    const apiDoc = readFileSync(resolve(repoRoot, "esure-docs/API.md"), "utf8");

    expect(apiDoc).toContain("### Exact-version scenario execution flow");
    expect(apiDoc).toContain("limit=20&cursor=2");
    expect(apiDoc).toContain("PERSISTENCE_REQUIRED");
    expect(apiDoc).toContain("SCENARIO_VERSION_NOT_FOUND");
    expect(apiDoc).toContain("SCENARIO_VERSION_MISMATCH");
    expect(apiDoc).toContain("curl -s -X POST http://localhost:3001/api/v1/runs");
  });
});
