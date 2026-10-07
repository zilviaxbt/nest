import { describe, expect, it, vi } from "vitest";
import type { NestSwapStatus } from "../domain/swap-status";
import type { SwapRecord } from "../domain/types";
import type { ProviderSwapStatus, SwapProvider } from "../provider/swap-provider";
import { InMemorySwapRepository } from "../stores/swap-repository";
import { ReconciliationService } from "./reconciliation-service";
import { SwapAnalyticsService } from "./swap-analytics-service";
import type { TransactionStatusService, TxVerification } from "./transaction-status-service";

const TX = `0x${"ab".repeat(32)}` as `0x${string}`;
const WALLET = "0x1111111111111111111111111111111111111111";

function makeRecord(overrides: Partial<SwapRecord> = {}): SwapRecord {
  const now = Date.now();
  return {
    id: "swap-1",
    provider: "UNISWAP",
    quoteId: "quote-1",
    correlationId: "corr",
    walletAddress: WALLET,
    recipient: WALLET,
    tokenInChainId: 4663,
    tokenOutChainId: 4663,
    tokenIn: "0x020bfc650a365f8bb26819deaabf3e21291018b4",
    tokenOut: "0x0000000000000000000000000000000000000000",
    quotedAmountIn: "1000",
    quotedAmountOut: "500",
    routeKind: "CLASSIC",
    feeMode: "NO_FEE",
    feeBps: 0,
    status: "SOURCE_TRANSACTION_SUBMITTED",
    sourceTransactionHash: TX,
    sourceAction: { id: "action-1", swapId: "swap-1", kind: "SEND_TRANSACTION", chainId: 4663,
      label: "Swap", transaction: { to: WALLET as `0x${string}`, data: "0x1234", chainId: 4663 } },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function providerWithStatus(status: ProviderSwapStatus): SwapProvider {
  return {
    name: "UNISWAP",
    getQuote: async () => {
      throw new Error("unused");
    },
    getApprovalStatus: async () => {
      throw new Error("unused");
    },
    buildExecution: async () => {
      throw new Error("unused");
    },
    getStatus: async () => status,
  };
}

function txStatusWith(result: TxVerification): TransactionStatusService {
  return { verify: vi.fn(async () => result) } as unknown as TransactionStatusService;
}

async function reconcile(
  record: SwapRecord,
  providerStatus: ProviderSwapStatus,
  rpc?: Partial<TxVerification>
): Promise<SwapRecord> {
  const repo = new InMemorySwapRepository();
  await repo.create(record);
  const service = new ReconciliationService({
    provider: providerWithStatus(providerStatus),
    swapRepository: repo,
    analytics: new SwapAnalyticsService(),
    txStatus: txStatusWith({ transactionFound: true, matchesAction: true, found: true, confirmed: true,
      success: !providerStatus.failed, actualAmountOut: providerStatus.actualAmountOut, ...rpc }),
  });
  return service.reconcileOne(record);
}

describe("ReconciliationService classic same-chain", () => {
  it("marks COMPLETED when the provider reports settled from SOURCE_TRANSACTION_SUBMITTED", async () => {
    const after = await reconcile(makeRecord(), {
      rawStatus: "SUCCESS",
      settled: true,
      failed: false,
      actualAmountOut: "499",
    });
    expect(after.status).toBe("COMPLETED" satisfies NestSwapStatus);
    expect(after.actualAmountOut).toBe("499");
    expect(after.destinationTransactionHash).toBe(TX);
    expect(after.completedAt).toBeDefined();
  });

  it("marks COMPLETED when the provider reports settled from SOURCE_TRANSACTION_PENDING", async () => {
    const after = await reconcile(makeRecord({ status: "SOURCE_TRANSACTION_PENDING" }), {
      rawStatus: "SUCCESS",
      settled: true,
      failed: false,
    });
    expect(after.status).toBe("COMPLETED");
  });

  it("uses a bound RPC receipt as settlement without inventing an actual output", async () => {
    const after = await reconcile(
      makeRecord(),
      { rawStatus: "unknown", settled: false, failed: false },
      { found: true, confirmed: true, success: true, from: WALLET }
    );
    expect(after.status).toBe("COMPLETED");
    expect(after.actualAmountOut).toBeUndefined();
    expect(after.destinationTransactionHash).toBe(TX);
  });

  it("fails the swap when the RPC receipt shows a revert", async () => {
    const after = await reconcile(
      makeRecord(),
      { rawStatus: "unknown", settled: false, failed: false },
      { found: true, confirmed: true, success: false, from: WALLET }
    );
    expect(after.status).toBe("FAILED");
    expect(after.failureCode).toBe("PROVIDER_REPORTED_FAILURE");
  });

  it("does NOT complete a cross-chain swap from source RPC alone", async () => {
    // Even on the SWAP status path, differing chain ids must keep waiting on
    // the provider — source receipt alone is not settlement.
    const after = await reconcile(
      makeRecord({
        tokenInChainId: 1,
        tokenOutChainId: 4663,
        status: "SOURCE_TRANSACTION_SUBMITTED",
      }),
      { rawStatus: "unknown", settled: false, failed: false },
      { found: true, confirmed: true, success: true, from: WALLET }
    );
    expect(after.status).toBe("SOURCE_TRANSACTION_SUBMITTED");
  });

  it("stays pending when neither provider nor RPC have confirmed yet", async () => {
    const after = await reconcile(
      makeRecord(),
      { rawStatus: "unknown", settled: false, failed: false },
      { found: false, confirmed: false, success: false }
    );
    expect(after.status).toBe("SOURCE_TRANSACTION_SUBMITTED");
  });
  it("does not accept provider success for an unrelated wallet transaction", async () => {
    const after = await reconcile(makeRecord(), { rawStatus: "SUCCESS", settled: true, failed: false },
      { transactionFound: true, matchesAction: false, found: false, success: false });
    expect(after.status).toBe("SOURCE_TRANSACTION_SUBMITTED");
    expect(after.actualAmountOut).toBeUndefined();
  });
  it("does not settle legacy records without an issued transaction binding", async () => {
    const after = await reconcile(makeRecord({ sourceAction: undefined }), { rawStatus: "SUCCESS", settled: true, failed: false });
    expect(after.status).toBe("SOURCE_TRANSACTION_SUBMITTED");
  });
  it("does not settle a plan solely from source-chain completion", async () => {
    const after = await reconcile(makeRecord({ providerPlanId: "plan-1", tokenInChainId: 1, tokenOutChainId: 4663 }),
      { rawStatus: "COMPLETE", settled: true, failed: false, destinationChainId: 1 });
    expect(after.status).toBe("SOURCE_TRANSACTION_SUBMITTED");
  });
});
