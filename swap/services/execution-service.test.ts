import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionService } from "./execution-service";
import { SwapAnalyticsService } from "./swap-analytics-service";
import { InMemoryQuoteStore } from "../stores/quote-store";
import { InMemorySwapRepository } from "../stores/swap-repository";
import { makeTokenRef } from "../domain/token-ref";
import { resetSwapConfigCache } from "../config/swap-config";
import type {
  ApprovalRequirement,
  ExecutionPayload,
  SwapProvider,
} from "../provider/swap-provider";
import type { ChainedPlanService } from "./chained-plan-service";
import type { StoredSwapQuote } from "../domain/types";
import type { NestExecuteRequest } from "@/lib/swap/types";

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

function makeService(provider: SwapProvider, quoteStore: InMemoryQuoteStore) {
  return new ExecutionService({
    provider,
    quoteStore,
    swapRepository: new InMemorySwapRepository(),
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
    const res = await makeService(provider, store).execute(REQ, "corr");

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
    const res = await makeService(provider, store).execute(REQ, "corr");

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
    const res = await makeService(provider, store).execute(REQ, "corr");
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
    const res = await makeService(provider, store).execute(REQ, "corr");

    expect(res.status).toBe("AWAITING_PERMIT_SIGNATURE");
    expect(res.action.kind).toBe("SIGN_TYPED_DATA");
    const stored = await store.get("quote-1");
    expect(stored?.consumedAt).toBeUndefined();
  });
});
