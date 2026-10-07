import { describe, expect, it, vi } from "vitest";
import { validateQuoteEcho } from "./quote-integrity";
import { quoteResponseSchema } from "./uniswap-schemas";
import { UniswapSwapProvider } from "./uniswap-adapter";
import type { UniswapClient } from "./uniswap-client";
import type { StoredSwapQuote } from "../../domain/types";
import { makeTokenRef } from "../../domain/token-ref";
import type { ProviderQuoteInput } from "../swap-provider";

const WALLET = "0x1111111111111111111111111111111111111111";
const TREASURY = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const expected = { tokenIn: WALLET, tokenOut: TOKEN, amount: "1000", sourceChainId: 4663, destinationChainId: 4663,
  recipient: WALLET, fee: { mode: "UNISWAP_INTEGRATOR_FEE" as const, bps: 30, recipient: TREASURY as `0x${string}` } };
function raw() { return { routing: "CLASSIC", quote: { input: { token: WALLET, amount: "1000" }, output: { token: TOKEN, amount: "100000" },
  aggregatedOutputs: [{ token: TOKEN, amount: "99700", recipient: WALLET }, { token: TOKEN, amount: "300", recipient: TREASURY, fee: "INTEGRATOR" }] } }; }
describe("provider trade and fee echo", () => {
  it("checks output fee and reports only the amount the wallet receives", () => {
    expect(validateQuoteEcho(quoteResponseSchema.parse(raw()), expected)).toEqual({ amountOut: "99700", feeAmount: "300" });
  });
  it.each(["recipient", "token", "bps", "amount", "input"])("rejects changed %s", (field) => {
    const r = raw();
    if (field === "recipient") r.quote.aggregatedOutputs[1].recipient = TOKEN;
    if (field === "token") r.quote.aggregatedOutputs[1].token = WALLET;
    if (field === "bps") r.quote.aggregatedOutputs[1].amount = "1000";
    if (field === "amount") r.quote.aggregatedOutputs[0].amount = "1";
    if (field === "input") r.quote.input.amount = "1001";
    expect(() => validateQuoteEcho(quoteResponseSchema.parse(r), expected)).toThrow();
  });
  it("rejects a hidden integrator output under a NO_FEE label", () => {
    expect(() => validateQuoteEcho(quoteResponseSchema.parse(raw()), { ...expected, fee: { mode: "NO_FEE", bps: 0 } })).toThrow();
  });
  it("refuses a missing fee echo instead of trusting the requested fee label", () => {
    const r = raw(); r.quote.aggregatedOutputs = [];
    expect(() => validateQuoteEcho(quoteResponseSchema.parse(r), expected)).toThrow();
  });
  it.each(["100000", "-1", "NaN"])("rejects an invalid wallet minimum %s", (minimum) => {
    const payload = { ...raw(), quote: { ...raw().quote, minAmountOut: minimum } };
    expect(() => validateQuoteEcho(quoteResponseSchema.parse(payload), expected)).toThrow();
  });
  it("revalidates a stored fee recipient before posting the execution payload", async () => {
    const payload = raw(); payload.quote.aggregatedOutputs[1].recipient = TOKEN;
    const post = vi.fn();
    const provider = new UniswapSwapProvider({ post } as unknown as UniswapClient);
    const quote = { providerPayload: payload, routeKind: "CLASSIC", tokenIn: { address: WALLET }, tokenOut: { address: TOKEN },
      tokenInChainId: 4663, tokenOutChainId: 4663, amountIn: "1000", recipient: WALLET,
      feeMode: expected.fee.mode, feeBps: expected.fee.bps, feeRecipient: TREASURY } as unknown as StoredSwapQuote;
    await expect(provider.buildExecution({ quote, simulate: true })).rejects.toMatchObject({ code: "QUOTE_MISMATCH" });
    expect(post).not.toHaveBeenCalled();
  });
  it("rejects BRIDGE routing for cross-chain before a fee label or plan can be invented", async () => {
    const payload = { ...raw(), routing: "BRIDGE" };
    const provider = new UniswapSwapProvider({ post: async () => payload } as unknown as UniswapClient);
    const input: ProviderQuoteInput = { tokenIn: makeTokenRef({ chainId: 1, address: WALLET, symbol: "IN", name: "Input", decimals: 18 }),
      tokenOut: makeTokenRef({ chainId: 4663, address: TOKEN, symbol: "OUT", name: "Output", decimals: 18 }),
      tokenInChainId: 1, tokenOutChainId: 4663, amount: "1000", swapper: WALLET, recipient: WALLET,
      tradeType: "EXACT_INPUT", slippageBps: 50, fee: { mode: "NO_FEE", bps: 0 }, allowUniswapX: false };
    await expect(provider.getQuote(input)).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
  });
  it("does not settle empty or source-only completed plans", async () => {
    for (const steps of [[], [{ stepIndex: 0, status: "COMPLETE", method: "SEND_TX", payloadType: "TX", chainId: 1 }]]) {
      const provider = new UniswapSwapProvider({ get: async () => ({ planId: "plan-1", status: "COMPLETE", currentStepIndex: 0, steps }) } as unknown as UniswapClient);
      expect((await provider.getStatus({ kind: "PLAN", id: "plan-1", destinationChainId: 4663 })).settled).toBe(false);
    }
  });
  it.each(["unsuccessful", "unfilled", "partially_filled", "new-vendor-state"])("never treats %s as completed", async (status) => {
    const client = { get: async () => ({ swaps: [{ status }] }) } as unknown as UniswapClient;
    const result = await new UniswapSwapProvider(client).getStatus({ kind: "SWAP", id: "hash", chainId: 4663 });
    expect(result.settled).toBe(false);
  });
  it("recognizes the exact success vocabulary", async () => {
    const client = { get: async () => ({ swaps: [{ status: "SUCCESS" }] }) } as unknown as UniswapClient;
    expect((await new UniswapSwapProvider(client).getStatus({ kind: "SWAP", id: "hash" })).settled).toBe(true);
  });
});
