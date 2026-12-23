import { describe, expect, it } from "vitest";
import { createAuthorableScenario, type ScenarioDetail } from "../../esure-frontend/src/lib/api.js";
import { validateScenarioDefinition } from "../src/scenario-schema.js";

describe("previewed scenario JSON export", () => {
  it("re-parses as a canonical backend definition without contentHash", () => {
    const preview: ScenarioDetail = {
      schemaVersion: 1,
      id: "preview-export",
      version: 7,
      name: "Preview export",
      description: "A Testnet scenario exported from its preview.",
      network: "testnet",
      contentHash: "sha256:preview-only-provenance",
      accounts: [
        { id: "sender", generate: true, fund: true },
        { id: "recipient", generate: true, fund: true },
      ],
      assets: [{ id: "xlm", type: "native" }],
      steps: [{ id: "pay", type: "payment", from: "sender", to: "recipient", asset: "xlm", amount: "1.0000001" }],
      assertions: [{ type: "stepSucceeded", step: "pay" }],
    };

    const output = createAuthorableScenario(preview);
    const parsed = validateScenarioDefinition(JSON.parse(JSON.stringify(output)));

    expect(parsed).toEqual(output);
    expect(parsed).not.toHaveProperty("contentHash");
    expect(parsed.steps[0]).toMatchObject({ amount: "1.0000001" });
  });
});
