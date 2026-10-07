import { describe, expect, it, vi } from "vitest";
import { encodeEventTopics, encodeAbiParameters, erc20Abi, type PublicClient } from "viem";
import { TransactionStatusService } from "./transaction-status-service";

const WALLET = "0x1111111111111111111111111111111111111111";
const TARGET = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const HASH = `0x${"ab".repeat(32)}` as `0x${string}`;
const action = { to: TARGET, data: "0x1234", value: "5", chainId: 4663 } as const;
const tx = { from: WALLET, to: TARGET, input: "0x1234", value: 5n, nonce: 9 };
function makeService(overrides: Record<string, unknown> = {}, logs: unknown[] = []) {
  const receipt = vi.fn(async () => ({ status: "success", logs }));
  const client = { getChainId: async () => 4663, getTransaction: async () => ({ ...tx, ...overrides }), getTransactionReceipt: receipt } as unknown as PublicClient;
  return { service: new TransactionStatusService(() => client), receipt };
}
describe("transaction verification", () => {
  it.each([{ from: TOKEN }, { to: TOKEN }, { input: "0x1235" }, { value: 6n }])("refuses a mismatching transaction field", async (changes) => {
    const { service, receipt } = makeService(changes);
    const result = await service.verify(4663, HASH, WALLET, action);
    expect(result.matchesAction).toBe(false);
    expect(result.success).toBe(false);
    expect(receipt).not.toHaveBeenCalled();
  });
  it("refuses the same transaction on a different chain", async () => {
    expect((await makeService().service.verify(1, HASH, WALLET, action)).matchesAction).toBe(false);
  });
  it("derives received token amount from receipt transfers, never the quote", async () => {
    const logs = [{ address: TOKEN, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: TARGET, to: WALLET } }),
      data: encodeAbiParameters([{ type: "uint256" }], [89n]) }];
    const result = await makeService({}, logs).service.verify(4663, HASH, WALLET, action, { token: TOKEN, recipient: WALLET });
    expect(result).toMatchObject({ matchesAction: true, found: true, success: true, actualAmountOut: "89", nonce: 9 });
  });
  it("keeps native received amount unknown without a balance trace", async () => {
    expect((await makeService().service.verify(4663, HASH, WALLET, action,
      { token: "0x0000000000000000000000000000000000000000", recipient: WALLET })).actualAmountOut).toBeUndefined();
  });
});
