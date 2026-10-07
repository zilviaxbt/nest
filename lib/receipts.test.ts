import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionState } from "@/lib/swap/hooks/useSwapExecution";
import type { NestSwapQuote, TokenRef } from "@/lib/swap/types";
import {
  RECEIPTS_CAP,
  RECEIPTS_STORAGE_KEY,
  RECEIPT_VERSION,
  isSwapReceipt,
  parseReceipts,
  receiptFromExecution,
  withReceipt,
  type SwapReceipt,
} from "./receipts";

function makeReceipt(overrides: Partial<SwapReceipt> = {}): SwapReceipt {
  return {
    v: RECEIPT_VERSION,
    id: "swap-1",
    kind: "swap",
    status: "completed",
    settledAt: 1_754_000_000_000,
    tokenInSymbol: "ETH",
    tokenOutSymbol: "HENS",
    chainInId: 4663,
    chainOutId: 4663,
    amountIn: "1.5",
    amountOut: "5032.1",
    ...overrides,
  };
}

const tokenRef = (symbol: string, overrides: Partial<TokenRef> = {}): TokenRef => ({
  chainId: 4663,
  address: "0x0000000000000000000000000000000000000001",
  symbol,
  name: symbol,
  decimals: 18,
  isNative: false,
  ...overrides,
});

function makeQuote(overrides: Partial<NestSwapQuote> = {}): NestSwapQuote {
  return {
    quoteId: "q-1",
    expiresAt: new Date(1_754_000_000_000).toISOString(),
    tokenIn: tokenRef("ETH", { isNative: true }),
    tokenOut: tokenRef("HENS"),
    amountIn: "1500000000000000000",
    amountOut: "5000000000000000000000",
    formattedAmountIn: "1.5",
    formattedAmountOut: "5000",
    routeKind: "SAME_CHAIN",
    executionKind: "CLASSIC",
    sourceChainId: 4663,
    destinationChainId: 4663,
    nestFeeBps: 15,
    nestFeeDisplay: "0.15%",
    routeSummary: [],
    warnings: [],
    ...overrides,
  };
}

function makeState(overrides: Partial<ExecutionState> = {}): ExecutionState {
  return {
    phase: "completed",
    status: "COMPLETED",
    currentAction: null,
    swapId: "swap-abc",
    planId: null,
    error: null,
    refusal: null,
    ...overrides,
  };
}

describe("isSwapReceipt", () => {
  it("accepts a well-formed record", () => {
    expect(isSwapReceipt(makeReceipt())).toBe(true);
  });

  it("rejects wrong versions, kinds, statuses and shapes", () => {
    expect(isSwapReceipt(null)).toBe(false);
    expect(isSwapReceipt("receipt")).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), v: 2 })).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), kind: "lp" })).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), status: "pending" })).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), id: "" })).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), settledAt: Number.NaN })).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), amountIn: 1.5 })).toBe(false);
    expect(isSwapReceipt({ ...makeReceipt(), sourceHash: 123 })).toBe(false);
  });
});

describe("parseReceipts", () => {
  it("returns [] for null, garbage, and non-arrays", () => {
    expect(parseReceipts(null)).toEqual([]);
    expect(parseReceipts(undefined)).toEqual([]);
    expect(parseReceipts("")).toEqual([]);
    expect(parseReceipts("{not json")).toEqual([]);
    expect(parseReceipts(JSON.stringify({ receipts: [] }))).toEqual([]);
  });

  it("drops malformed entries and keeps valid ones", () => {
    const good = makeReceipt();
    const raw = JSON.stringify([good, { junk: true }, 42, null]);
    expect(parseReceipts(raw)).toEqual([good]);
  });

  it("re-asserts newest-first order and the cap on external edits", () => {
    const older = makeReceipt({ id: "a", settledAt: 1000 });
    const newer = makeReceipt({ id: "b", settledAt: 2000 });
    expect(parseReceipts(JSON.stringify([older, newer]))).toEqual([newer, older]);

    const many = Array.from({ length: RECEIPTS_CAP + 20 }, (_, i) =>
      makeReceipt({ id: `r-${i}`, settledAt: i })
    );
    const parsed = parseReceipts(JSON.stringify(many));
    expect(parsed).toHaveLength(RECEIPTS_CAP);
    expect(parsed[0]!.id).toBe(`r-${RECEIPTS_CAP + 19}`);
  });
});

describe("withReceipt", () => {
  it("prepends newest first", () => {
    const first = makeReceipt({ id: "a" });
    const second = makeReceipt({ id: "b" });
    expect(withReceipt([first], second).map((r) => r.id)).toEqual(["b", "a"]);
  });

  it("dedupes by id: the replacement moves to the front", () => {
    const a = makeReceipt({ id: "a", status: "failed" });
    const b = makeReceipt({ id: "b" });
    const aAgain = makeReceipt({ id: "a", status: "completed" });
    const merged = withReceipt([b, a], aAgain);
    expect(merged.map((r) => r.id)).toEqual(["a", "b"]);
    expect(merged[0]!.status).toBe("completed");
  });

  it("caps at RECEIPTS_CAP, dropping the oldest", () => {
    const full = Array.from({ length: RECEIPTS_CAP }, (_, i) =>
      makeReceipt({ id: `r-${i}` })
    );
    const next = withReceipt(full, makeReceipt({ id: "newest" }));
    expect(next).toHaveLength(RECEIPTS_CAP);
    expect(next[0]!.id).toBe("newest");
    expect(next.some((r) => r.id === `r-${RECEIPTS_CAP - 1}`)).toBe(false);
  });
});

describe("receiptFromExecution", () => {
  it("returns null while in flight or without a quote", () => {
    expect(receiptFromExecution(makeState({ phase: "polling" }), makeQuote())).toBeNull();
    expect(receiptFromExecution(makeState(), null)).toBeNull();
  });

  it("maps a completed execution: actual amount out, fees, hashes", () => {
    const state = makeState({
      actualAmountOut: "5032000000000000000000",
      sourceHash: "0xsrc",
      destinationHash: "0xdst",
    });
    const quote = makeQuote({
      estimatedNestFeeUsd: "0.12",
      estimatedNetworkCostUsd: "0.42",
      sourceChainId: 1,
      destinationChainId: 4663,
    });
    const r = receiptFromExecution(state, quote, 1_754_000_123_456);
    expect(r).not.toBeNull();
    expect(r!).toMatchObject({
      v: RECEIPT_VERSION,
      id: "swap-abc",
      kind: "swap",
      status: "completed",
      settledAt: 1_754_000_123_456,
      tokenInSymbol: "ETH",
      tokenOutSymbol: "HENS",
      chainInId: 1,
      chainOutId: 4663,
      amountIn: "1.5",
      amountOut: "5032",
      feeDisplay: "0.15%",
      feeUsd: "0.12",
      networkCostUsd: "0.42",
      sourceHash: "0xsrc",
      destinationHash: "0xdst",
    });
    expect(r!.error).toBeUndefined();
    expect(isSwapReceipt(r)).toBe(true);
  });

  it("falls back to the quoted amount out when no actual amount is known", () => {
    const r = receiptFromExecution(makeState(), makeQuote(), 1);
    expect(r!.amountOut).toBe("5000");
  });

  it("omits the destination hash when it equals the source hash", () => {
    const state = makeState({ sourceHash: "0xsame", destinationHash: "0xsame" });
    const r = receiptFromExecution(state, makeQuote(), 1);
    expect(r!.sourceHash).toBe("0xsame");
    expect(r!.destinationHash).toBeUndefined();
  });

  it("maps a failure: error kept, no amount out, local id when unsubmitted", () => {
    const state = makeState({
      phase: "failed",
      status: "FAILED",
      swapId: null,
      error: "You rejected the request in your wallet.",
    });
    const r = receiptFromExecution(state, makeQuote(), 7);
    expect(r!.status).toBe("failed");
    expect(r!.amountOut).toBeUndefined();
    expect(r!.error).toBe("You rejected the request in your wallet.");
    expect(r!.id.startsWith("local-")).toBe(true);
    expect(isSwapReceipt(r)).toBe(true);
  });
});

describe("storage shell", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** Minimal localStorage + window stub for the node test environment. */
  function stubWindow() {
    const store = new Map<string, string>();
    const localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    vi.stubGlobal("window", {
      localStorage,
      addEventListener: () => undefined,
    });
    return store;
  }

  it("round-trips add → snapshot → clear and notifies subscribers", async () => {
    const store = stubWindow();
    vi.resetModules();
    const receipts = await import("./receipts");

    expect(receipts.getReceiptsSnapshot()).toEqual([]);

    let ticks = 0;
    const unsubscribe = receipts.subscribeReceipts(() => {
      ticks += 1;
    });

    receipts.addReceipt(makeReceipt({ id: "a" }));
    receipts.addReceipt(makeReceipt({ id: "b" }));
    expect(ticks).toBe(2);

    const snapshot = receipts.getReceiptsSnapshot();
    expect(snapshot.map((r) => r.id)).toEqual(["b", "a"]);
    // Stable reference between writes (useSyncExternalStore contract).
    expect(receipts.getReceiptsSnapshot()).toBe(snapshot);
    // Persisted under the versioned key.
    expect(receipts.parseReceipts(store.get(RECEIPTS_STORAGE_KEY)!)).toHaveLength(2);

    receipts.clearReceipts();
    expect(ticks).toBe(3);
    expect(receipts.getReceiptsSnapshot()).toEqual([]);
    expect(store.has(RECEIPTS_STORAGE_KEY)).toBe(false);
    unsubscribe();
  });

  it("is a silent no-op without a window (server)", async () => {
    vi.resetModules();
    const receipts = await import("./receipts");
    expect(() => receipts.addReceipt(makeReceipt())).not.toThrow();
    expect(receipts.getReceiptsSnapshot()).toEqual([]);
    expect(receipts.getServerReceiptsSnapshot()).toEqual([]);
  });
});
