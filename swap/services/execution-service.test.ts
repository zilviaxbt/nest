import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionService } from "./execution-service";
import { SwapAnalyticsService } from "./swap-analytics-service";
import { InMemoryQuoteStore } from "../stores/quote-store";
import { InMemorySwapRepository } from "../stores/swap-repository";
import { makeTokenRef } from "../domain/token-ref";
import { SwapError } from "../domain/errors";
import { resetSwapConfigCache } from "../config/swap-config";
import { resetRegionConfigCache } from "../config/region-config";
import type { SwapRequestContext } from "../domain/region-policy";
import type {
  ApprovalRequirement,
  ExecutionPayload,
  SwapProvider,
} from "../provider/swap-provider";
import type { ChainedPlanService } from "./chained-plan-service";
import type { StoredSwapQuote } from "../domain/types";
import type { NestExecuteRequest } from "@/lib/swap/types";
import { NVDA, UNLISTED_ISSUER_TOKEN, USDG } from "../testing/region-fixtures";

/** A verified, unrestricted country: most tests here are about everything but the region block. */
const ALLOWED: SwapRequestContext = { country: "DE", countryReason: "edge" };
const US: SwapRequestContext = { country: "US", countryReason: "edge" };

const WALLET = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const TOKEN = "0x020bfc650a365f8bb26819deaabf3e21291018b4" as `0x${string}`;
const PROXY = "0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9" as `0x${string}`;
const ROUTER = "0x8876789976dEcBfCbBbe364623C63652db8C0904" as `0x${string}`;

function makeQuote(overrides: Partial<StoredSwapQuote> = {}): StoredSwapQuote {
  const now = Date.now();
  return {
    id: "quote-1",
    provider: "UNISWAP",
    correlationId: "corr",
    walletAddress: WALLET,
    recipient: WALLET,
    tokenIn: makeTokenRef({ chainId: 4663, address: TOKEN, symbol: "CASHCAT", name: "Cash Cat", decimals: 18 }),
    tokenOut: makeTokenRef({ chainId: 4663, address: "0x0000000000000000000000000000000000000000", symbol: "ETH", name: "Ether", decimals: 18 }),
    tokenInChainId: 4663,
    tokenOutChainId: 4663,
    amountIn: "5000000000000000000",
    expectedAmountOut: "433000000000000",
    tradeType: "EXACT_INPUT",
    slippageBps: 50,
    routeKind: "CLASSIC",
    requiresPermitSignature: false,
    permitTypedData: null,
    permit2Disabled: true,
    feeMode: "NO_FEE",
    feeBps: 0,
    providerPayload: { routing: "CLASSIC", quote: {} },
    createdAt: now,
    expiresAt: now + 30_000,
    ...overrides,
  };
}

/** Provider whose approval + execution behavior is scripted per test. */
function fakeProvider(opts: {
  approval: ApprovalRequirement;
  execution?: ExecutionPayload;
}): SwapProvider {
  return {
    name: "UNISWAP",
    getQuote: async () => {
      throw new Error("not used");
    },
    getApprovalStatus: async () => opts.approval,
    buildExecution: async () =>
      opts.execution ?? {
        kind: "TRANSACTION",
        chainId: 4663,
        transaction: { to: PROXY, data: "0x3593564c", value: "0", chainId: 4663 },
      },
    getStatus: async () => ({ rawStatus: "SUCCESS", settled: true, failed: false }),
  } as unknown as SwapProvider;
}

function makeService(
  provider: SwapProvider,
  quoteStore: InMemoryQuoteStore,
  swapRepository: InMemorySwapRepository = new InMemorySwapRepository()
) {
  return new ExecutionService({
    provider,
    quoteStore,
    swapRepository,
    chainedPlan: {} as unknown as ChainedPlanService,
    analytics: new SwapAnalyticsService(),
  });
}

const REQ: NestExecuteRequest = { quoteId: "quote-1", walletAddress: WALLET };

describe("ExecutionService approval gate", () => {
  beforeEach(() => {
    resetSwapConfigCache();
    process.env.NEST_SWAP_ENABLED = "true";
  });
  afterEach(() => {
    resetSwapConfigCache();
    delete process.env.NEST_SWAP_ENABLED;
  });

  it("returns an approval transaction first and does NOT consume the quote (proxy flow)", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(makeQuote());
    const provider = fakeProvider({
      approval: {
        kind: "TRANSACTION",
        chainId: 4663,
        token: TOKEN,
        spender: PROXY,
        unlimited: true,
        transaction: { to: TOKEN, data: "0x095ea7b3", value: "0", chainId: 4663 },
      },
    });
    const res = await makeService(provider, store).execute(REQ, "corr", ALLOWED);

    expect(res.status).toBe("AWAITING_APPROVAL_SIGNATURE");
    expect(res.action.kind).toBe("SEND_TRANSACTION");
    if (res.action.kind === "SEND_TRANSACTION") {
      expect(res.action.approval?.spender).toBe(PROXY);
      expect(res.action.approval?.unlimited).toBe(true);
    }
    // Quote must remain reusable for the follow-up execute after approval mines.
    const stored = await store.get("quote-1");
    expect(stored?.consumedAt).toBeUndefined();
  });

  it("builds the swap transaction once approval is satisfied and consumes the quote", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(makeQuote());
    const provider = fakeProvider({ approval: { kind: "NONE" } });
    const res = await makeService(provider, store).execute(REQ, "corr", ALLOWED);

    expect(res.status).toBe("AWAITING_SWAP_SIGNATURE");
    expect(res.action.kind).toBe("SEND_TRANSACTION");
    if (res.action.kind === "SEND_TRANSACTION") {
      expect(res.action.approval).toBeUndefined();
      expect(res.action.transaction.to).toBe(PROXY);
    }
    const stored = await store.get("quote-1");
    expect(stored?.consumedAt).toBeTruthy();
  });

  it("skips the approval gate for native input (no approval needed)", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(
      makeQuote({
        tokenIn: makeTokenRef({
          chainId: 4663,
          address: "0x0000000000000000000000000000000000000000",
          symbol: "ETH",
          name: "Ether",
          decimals: 18,
        }),
        tokenOut: makeTokenRef({ chainId: 4663, address: TOKEN, symbol: "CASHCAT", name: "Cash Cat", decimals: 18 }),
      })
    );
    const provider = fakeProvider({ approval: { kind: "NONE" } });
    const res = await makeService(provider, store).execute(REQ, "corr", ALLOWED);
    expect(res.status).toBe("AWAITING_SWAP_SIGNATURE");
  });

  it("requests the permit signature before the swap when required (EOA Permit2 flow)", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(
      makeQuote({
        permit2Disabled: false,
        requiresPermitSignature: true,
        permitTypedData: {
          domain: { name: "Permit2", chainId: 4663 },
          types: { PermitSingle: [{ name: "spender", type: "address" }] },
          values: { spender: ROUTER },
          primaryType: "PermitSingle",
        },
      })
    );
    // Approval already granted to Permit2 -> gate returns NONE, then permit sign.
    const provider = fakeProvider({ approval: { kind: "NONE" } });
    const res = await makeService(provider, store).execute(REQ, "corr", ALLOWED);

    expect(res.status).toBe("AWAITING_PERMIT_SIGNATURE");
    expect(res.action.kind).toBe("SIGN_TYPED_DATA");
    const stored = await store.get("quote-1");
    expect(stored?.consumedAt).toBeUndefined();
  });
});

describe("ExecutionService single-use enforcement", () => {
  beforeEach(() => {
    resetSwapConfigCache();
    process.env.NEST_SWAP_ENABLED = "true";
  });
  afterEach(() => {
    resetSwapConfigCache();
    delete process.env.NEST_SWAP_ENABLED;
  });

  it("lets only one of two concurrent executions consume the same quote", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(makeQuote());
    const repository = new InMemorySwapRepository();
    const service = makeService(fakeProvider({ approval: { kind: "NONE" } }), store, repository);

    // Both calls load the quote and see `consumedAt` unset before either reaches
    // the claim — exactly the interleaving a read-then-write allowed through.
    const results = await Promise.allSettled([
      service.execute(REQ, "corr-a", ALLOWED),
      service.execute(REQ, "corr-b", ALLOWED),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "QUOTE_ALREADY_USED" });
    // One record only: a second terminal transaction was never minted.
    expect(await repository.listReconcilable()).toHaveLength(1);
  });

  it("releases the claim when the terminal action fails to build", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(makeQuote());
    const repository = new InMemorySwapRepository();
    const provider = fakeProvider({ approval: { kind: "NONE" } });
    provider.buildExecution = async () => {
      throw new SwapError("PROVIDER_UNAVAILABLE", "Upstream unavailable.");
    };

    await expect(makeService(provider, store, repository).execute(REQ, "corr", ALLOWED)).rejects.toThrow(
      "Upstream unavailable."
    );
    // Nothing signable was produced, so the quote is not spent.
    expect((await store.get("quote-1"))?.consumedAt).toBeUndefined();
    // ...and the abandoned record is terminal, not left for the sweep to chase.
    expect(await repository.listReconcilable()).toHaveLength(0);

    const retry = await makeService(fakeProvider({ approval: { kind: "NONE" } }), store).execute(
      REQ,
      "corr-retry",
      ALLOWED
    );
    expect(retry.status).toBe("AWAITING_SWAP_SIGNATURE");
  });
});

describe("ExecutionService region gate", () => {
  const usdg = makeTokenRef({ chainId: 4663, address: USDG, symbol: "USDG", name: "Global Dollar", decimals: 6 });
  const nvda = makeTokenRef({ chainId: 4663, address: NVDA, symbol: "NVDA", name: "NVIDIA • Robinhood Token", decimals: 18 });
  const buyNvda = (overrides: Partial<StoredSwapQuote> = {}) =>
    makeQuote({ tokenIn: usdg, tokenOut: nvda, amountIn: "1000000", stockTokens: { tokenIn: null, tokenOut: "list" }, ...overrides });

  /** The fake provider with both Uniswap-facing calls as spies. */
  function spyProvider(approval: ApprovalRequirement = { kind: "NONE" }) {
    const provider = fakeProvider({ approval });
    const getApprovalStatus = vi.fn(provider.getApprovalStatus);
    const buildExecution = vi.fn(provider.buildExecution);
    return { provider: { ...provider, getApprovalStatus, buildExecution } as SwapProvider, getApprovalStatus, buildExecution };
  }

  beforeEach(() => {
    resetSwapConfigCache();
    resetRegionConfigCache();
    process.env.NEST_SWAP_ENABLED = "true";
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    resetSwapConfigCache();
    resetRegionConfigCache();
    delete process.env.NEST_SWAP_ENABLED;
    vi.restoreAllMocks();
  });

  it("T-X1: refuses a US execute of a USDG→NVDA quote before any provider call, claim or record", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(buyNvda());
    const repository = new InMemorySwapRepository();
    const spies = spyProvider();

    await expect(makeService(spies.provider, store, repository).execute(REQ, "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      httpStatus: 451,
      token: { chainId: 4663, address: NVDA, symbol: "NVDA" },
    });
    expect(spies.getApprovalStatus).not.toHaveBeenCalled();
    expect(spies.buildExecution).not.toHaveBeenCalled();
    expect((await store.get("quote-1"))?.consumedAt).toBeUndefined();
    expect(await repository.listReconcilable()).toHaveLength(0);
  });

  it("T-X2: refuses the permit-signed re-call too, before buildExecution", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(buyNvda({ requiresPermitSignature: true, permit2Disabled: false }));
    const spies = spyProvider();
    const signed: NestExecuteRequest = { ...REQ, permitSignature: `0x${"ab".repeat(65)}` };

    await expect(makeService(spies.provider, store).execute(signed, "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
    });
    expect(spies.buildExecution).not.toHaveBeenCalled();
    expect((await store.get("quote-1"))?.consumedAt).toBeUndefined();
  });

  it("T-X3: honours a codehash verdict stored at quote time for a token outside the registry, with no RPC", async () => {
    const store = new InMemoryQuoteStore();
    const unlisted = makeTokenRef({ chainId: 4663, address: UNLISTED_ISSUER_TOKEN, symbol: "NEWT", decimals: 18 });
    await store.put(buyNvda({ tokenOut: unlisted, stockTokens: { tokenIn: null, tokenOut: "codehash" } }));
    const spies = spyProvider();

    await expect(makeService(spies.provider, store).execute(REQ, "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
      token: { address: UNLISTED_ISSUER_TOKEN, symbol: "NEWT" },
      detail: { stage: "execute", stockSource: "codehash" },
    });
    expect(spies.getApprovalStatus).not.toHaveBeenCalled();
  });

  it("refuses a quote minted before the deploy (no stored verdict) through the registry", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(buyNvda({ stockTokens: undefined }));
    await expect(makeService(spyProvider().provider, store).execute(REQ, "corr", US)).rejects.toMatchObject({
      code: "REGION_RESTRICTED",
    });
  });

  it("T-X4: the same NVDA quote executes unchanged from an allowed region", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(buyNvda());
    const spies = spyProvider({
      kind: "TRANSACTION",
      chainId: 4663,
      token: USDG,
      spender: PROXY,
      unlimited: true,
      transaction: { to: USDG, data: "0x095ea7b3", value: "0", chainId: 4663 },
    });

    const res = await makeService(spies.provider, store).execute(REQ, "corr", ALLOWED);
    expect(res.status).toBe("AWAITING_APPROVAL_SIGNATURE");
    expect(spies.getApprovalStatus).toHaveBeenCalledTimes(1);
  });

  it("T-X5: a swap with no Stock Token executes unchanged from the US", async () => {
    const store = new InMemoryQuoteStore();
    await store.put(makeQuote()); // CASHCAT → ETH
    const res = await makeService(spyProvider().provider, store).execute(REQ, "corr", US);
    expect(res.status).toBe("AWAITING_SWAP_SIGNATURE");
  });
});
