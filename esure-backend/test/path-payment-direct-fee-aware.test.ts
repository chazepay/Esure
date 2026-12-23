import { Account, Horizon, Transaction } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScenarioRegistry } from "../src/scenarios.js";
import { StellarTestnetGateway, canonicalDecimal } from "../src/stellar-gateway.js";

afterEach(() => vi.restoreAllMocks());

describe("path-payment-direct fee-aware assertions (#535)", () => {
  it("declares the exact USDC receipt and the sender's fee-aware XLM spend", () => {
    const scenario = createScenarioRegistry().find("path-payment-direct")!;
    expect(scenario.assertions).toEqual(expect.arrayContaining([
      { type: "balanceEquals", account: "recipient", asset: "usdc", amount: "5" },
      { type: "balanceChangedBy", account: "recipient", asset: "usdc", amount: "5" },
      { type: "feeAwareNativeBalanceDelta", account: "sender", asset: "xlm", amount: "-5", step: "pay-usdc-direct" },
    ]));
    // The sender signs nothing but the path payment, so its whole native delta
    // is attributable to that one step's source amount and fee.
    const senderSteps = scenario.steps.filter((step) => "from" in step ? step.from === "sender" : "account" in step && step.account === "sender");
    expect(senderSteps.map((step) => step.id)).toEqual(["pay-usdc-direct"]);
  });

  it.each([
    ["exact spend plus fee and exact receipt", "9994.99999", "-5.00001", "5", "passed", "passed"],
    ["sender charged one stroop more than amount plus fee", "9994.9999899", "-5.0000101", "5", "failed", "passed"],
    ["fee ignored: sender spent only the source amount", "9995", "-5", "5", "failed", "passed"],
    ["recipient one stroop short", "9994.99999", "-5.00001", "4.9999999", "passed", "failed"],
  ] as const)("evaluates %s", async (_label, senderFinal, senderDelta, recipientFinal, feeStatus, receiptStatus) => {
    const scenario = createScenarioRegistry().find("path-payment-direct")!;
    let sender: string | undefined;
    let recipient: string | undefined;
    let issuer: string | undefined;
    let converted = false;
    vi.spyOn(Horizon.Server.prototype, "loadAccount").mockImplementation(async (key) => {
      // Every generated account starts with 10000 XLM; only the conversion
      // changes the sender's native balance and the recipient's USDC line.
      const balances: unknown[] = [{ asset_type: "native", balance: converted && key === sender ? senderFinal : "10000" }];
      if (converted && key === recipient) balances.push({ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: issuer, balance: recipientFinal, limit: "1000" });
      return Object.assign(new Account(key, "1"), { balances }) as unknown as Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
    });
    vi.spyOn(Horizon.Server.prototype, "fetchTimebounds").mockResolvedValue({ minTime: 0, maxTime: 2_000_000_000 });
    const submit = vi.spyOn(Horizon.Server.prototype, "submitTransaction").mockImplementation(async (transaction) => {
      const operation = (transaction as Transaction).operations[0]!;
      if (operation.type === "pathPaymentStrictReceive") {
        sender = (transaction as Transaction).source;
        recipient = operation.destination;
        issuer = operation.destAsset.getIssuer();
        converted = true;
      }
      return { hash: "c".repeat(64), ledger: 77, fee_charged: "100" } as unknown as Horizon.HorizonApi.SubmitTransactionResponse;
    });
    const funding = vi.fn<typeof fetch>().mockImplementation(async () => new Response("{}", { status: 200 }));
    const gateway = new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", { fetch: funding });
    const { steps, assertions } = await gateway.execute(scenario);

    const payment = submit.mock.calls.map(([tx]) => (tx as Transaction).operations[0]!).find((op) => op.type === "pathPaymentStrictReceive");
    if (payment?.type !== "pathPaymentStrictReceive") throw new Error("Expected a strict-receive path payment");
    expect(canonicalDecimal(payment.sendMax)).toBe("10");
    expect(canonicalDecimal(payment.destAmount)).toBe("5");
    expect(steps.find((step) => step.id === "pay-usdc-direct")?.feeCharged).toBe("100");

    const fee = assertions.find((a) => a.type === "feeAwareNativeBalanceDelta")!;
    expect(fee.status).toBe(feeStatus);
    expect(fee.expected).toEqual({ amount: "-5", fee: "0.00001", total: "-5.00001" });
    expect(fee.actual).toEqual({ delta: senderDelta, fee: "0.00001" });
    expect(assertions.find((a) => a.type === "balanceChangedBy")?.status).toBe(receiptStatus);
    expect(assertions.find((a) => a.type === "balanceEquals")?.status).toBe(receiptStatus);
  });
});
