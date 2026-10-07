import { describe, expect, it, vi } from "vitest";
import { SwapService, type SwapServiceDeps } from "./swap-service";
import { InMemorySwapRepository } from "../stores/swap-repository";
import type { SwapRecord } from "../domain/types";

const WALLET = "0x1111111111111111111111111111111111111111";
const HASH = `0x${"ab".repeat(32)}` as `0x${string}`;
const REPLACEMENT = `0x${"cd".repeat(32)}` as `0x${string}`;
function record(): SwapRecord {
  return { id: "swap-1", provider: "UNISWAP", quoteId: "q", correlationId: "c", walletAddress: WALLET, recipient: WALLET,
    tokenInChainId: 4663, tokenOutChainId: 4663, tokenIn: WALLET, tokenOut: WALLET,
    quotedAmountIn: "100", quotedAmountOut: "90", routeKind: "CLASSIC", feeMode: "NO_FEE", feeBps: 0,
    status: "AWAITING_SWAP_SIGNATURE", createdAt: Date.now(), updatedAt: Date.now(),
    sourceAction: { id: "action-1", swapId: "swap-1", label: "Swap", kind: "SEND_TRANSACTION", chainId: 4663,
      transaction: { to: WALLET, data: "0x1234", chainId: 4663, value: "0" } } };
}
async function setup(r = record()) {
  const repo = new InMemorySwapRepository(); await repo.create(r);
  const verify = vi.fn(async () => ({ transactionFound: true, matchesAction: true, found: false, confirmed: false, success: false, nonce: 9 }));
  const deps = { swapRepository: repo, txStatus: { verify }, reconciliation: { reconcileOne: async () => r },
    chainedPlan: { refresh: vi.fn() } } as unknown as SwapServiceDeps;
  return { service: new SwapService(deps), r, verify, repo };
}
describe("submission and private settlement details", () => {
  it.each([{ actionId: "wrong", chainId: 4663 }, { actionId: "action-1", chainId: 1 }])("rejects reports outside the issued action and source chain", async (report) => {
    const { service, r, verify } = await setup();
    await expect(service.submission(r.id, { ...report, transactionHash: HASH }, WALLET)).rejects.toMatchObject({ code: "QUOTE_MISMATCH" });
    expect(verify).not.toHaveBeenCalled(); expect(r.sourceTransactionHash).toBeUndefined();
  });
  it("requires an authenticated owner supplied by the route", async () => {
    const { service, r, verify } = await setup();
    await expect(service.submission(r.id, { actionId: "action-1", chainId: 4663, transactionHash: HASH })).rejects.toMatchObject({ code: "WALLET_MISMATCH" });
    expect(verify).not.toHaveBeenCalled();
  });
  it("allows an independently verified same-nonce replacement", async () => {
    const { service, r, verify } = await setup();
    r.sourceTransactionHash = HASH;
    await service.submission(r.id, { actionId: "action-1", chainId: 4663, transactionHash: REPLACEMENT }, WALLET);
    expect(r.sourceTransactionHash).toBe(REPLACEMENT);
    expect(verify).toHaveBeenCalledWith(4663, REPLACEMENT, WALLET, r.sourceAction?.transaction, expect.any(Object));
  });
  it("rejects an unrelated hash without pinning it on the record", async () => {
    const { service, r, verify } = await setup();
    verify.mockResolvedValue({ transactionFound: true, matchesAction: false, found: false, confirmed: false, success: false, nonce: 9 });
    await expect(service.submission(r.id, { actionId: "action-1", chainId: 4663, transactionHash: HASH }, WALLET)).rejects.toMatchObject({ code: "QUOTE_MISMATCH" });
    expect(r.sourceTransactionHash).toBeUndefined();
  });
  it.each(["different nonce", "successful original"])("refuses replacement with %s", async (scenario) => {
    const { service, r, verify } = await setup();
    r.sourceTransactionHash = HASH;
    verify.mockResolvedValueOnce({ transactionFound: true, matchesAction: true, found: false, confirmed: false, success: false, nonce: 9 });
    verify.mockResolvedValueOnce({ transactionFound: scenario !== "unindexed original", matchesAction: scenario !== "unindexed original",
      found: scenario === "successful original", confirmed: scenario === "successful original", success: scenario === "successful original",
      nonce: scenario === "different nonce" ? 8 : scenario === "unindexed original" ? undefined : 9 } as never);
    await expect(service.submission(r.id, { actionId: "action-1", chainId: 4663, transactionHash: REPLACEMENT }, WALLET))
      .rejects.toMatchObject({ code: "QUOTE_MISMATCH" });
    expect(r.sourceTransactionHash).toBe(HASH);
  });
  it("allows a proven action to replace a hash that was never independently observed", async () => {
    const { service, r, verify } = await setup();
    r.sourceTransactionHash = HASH;
    verify.mockResolvedValueOnce({ transactionFound: true, matchesAction: true, found: false, confirmed: false, success: false, nonce: 9 });
    verify.mockResolvedValueOnce({ transactionFound: false, matchesAction: false, found: false, confirmed: false, success: false, nonce: undefined } as never);
    await service.submission(r.id, { actionId: "action-1", chainId: 4663, transactionHash: REPLACEMENT }, WALLET);
    expect(r.sourceTransactionHash).toBe(REPLACEMENT);
  });
  it("retains an observed nonce when a repeated report temporarily cannot find the transaction", async () => {
    const { service, r, verify } = await setup();
    r.sourceTransactionHash = HASH; r.sourceTransactionNonce = 9;
    verify.mockResolvedValue({ transactionFound: false, matchesAction: false, found: false, confirmed: false, success: false, nonce: undefined } as never);
    await service.submission(r.id, { actionId: "action-1", chainId: 4663, transactionHash: HASH }, WALLET);
    expect(r.sourceTransactionNonce).toBe(9);
  });
  it("returns actual settlement only to the authenticated owner", async () => {
    const r = { ...record(), status: "COMPLETED" as const, actualAmountOut: "89", destinationTransactionHash: HASH };
    const { service } = await setup(r);
    expect(await service.status(r.id)).not.toHaveProperty("actualAmountOut");
    expect(await service.status(r.id, WALLET)).toMatchObject({ actualAmountOut: "89", destinationTransactionHash: HASH });
    await expect(service.status(r.id, "0x2222222222222222222222222222222222222222")).rejects.toMatchObject({ code: "WALLET_MISMATCH" });
  });
});
