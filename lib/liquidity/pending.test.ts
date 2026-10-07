import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearStuckLiquidityTransaction,
  LIQUIDITY_STUCK_AFTER_MS,
  readLiquidityTransaction,
  resetLiquidityTransactionsForTests,
  writeLiquidityTransaction,
  type LiquidityTransaction,
} from "./pending";

afterEach(() => {
  resetLiquidityTransactionsForTests();
  vi.unstubAllGlobals();
});

/** A window whose localStorage is one in-memory map, as a single browser profile has. */
function stubBrowser(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const localStorage = {
    getItem: vi.fn((k: string) => store.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => { store.set(k, v); }),
  };
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { localStorage, dispatchEvent });
  return { store, localStorage, dispatchEvent };
}

const key = (owner: string) => `nest:liquidity:transaction:${owner.toLowerCase()}`;

describe("liquidity pending recovery", () => {
  it("restores a pending transaction from browser storage", () => {
    const owner = `0x${"ab".repeat(20)}`;
    const row = { owner, hash: `0x${"ab".repeat(32)}`, chainId: 4663, submittedAt: 1, status: "pending" };
    const { localStorage, dispatchEvent } = stubBrowser({ [key(owner)]: JSON.stringify(row) });
    expect(readLiquidityTransaction(owner.toUpperCase())).toEqual(row);
    writeLiquidityTransaction({ ...readLiquidityTransaction(owner)!, status: "confirmed" });
    expect(JSON.parse(localStorage.setItem.mock.calls[0][1])).toMatchObject({ status: "confirmed", hash: row.hash });
    expect(dispatchEvent).toHaveBeenCalled();
  });

  it("rejects a stored transaction from another chain or wallet", () => {
    const owner = `0x${"cd".repeat(20)}`;
    vi.stubGlobal("window", { localStorage: { getItem: () => JSON.stringify({
      owner, hash: `0x${"cd".repeat(32)}`, chainId: 1, submittedAt: 1, status: "pending",
    }) } });
    expect(readLiquidityTransaction(owner)).toBeNull();
  });

  it("rejects a stored row with an unknown status or a malformed nonce", () => {
    const owner = `0x${"12".repeat(20)}`;
    const base = { owner, hash: `0x${"12".repeat(32)}`, chainId: 4663, submittedAt: 1 };
    for (const bad of [
      { ...base, status: "mined" },
      { ...base, status: "pending", nonce: -1 },
      { ...base, status: "pending", nonce: 1.5 },
      { ...base, status: "pending", nonce: "7" },
    ]) {
      stubBrowser({ [key(owner)]: JSON.stringify(bad) });
      expect(readLiquidityTransaction(owner)).toBeNull();
    }
    stubBrowser({ [key(owner)]: JSON.stringify({ ...base, status: "replaced", nonce: 7 }) });
    expect(readLiquidityTransaction(owner)).toMatchObject({ status: "replaced", nonce: 7 });
  });

  it("keeps a broadcast hash in memory when browser storage fails", () => {
    const owner = `0x${"ef".repeat(20)}`;
    const row = { owner, hash: `0x${"ef".repeat(32)}` as const, chainId: 4663, submittedAt: 2, status: "pending" as const };
    vi.stubGlobal("window", { localStorage: {
      getItem: () => JSON.stringify({ ...row, submittedAt: 1, status: "confirmed" }),
      setItem: () => { throw new Error("storage disabled"); },
    }, dispatchEvent: vi.fn() });
    writeLiquidityTransaction(row);
    expect(readLiquidityTransaction(owner)).toEqual(row);
    // With storage disabled recovery lasts only for this loaded page; no reload guarantee.
  });
});

describe("liquidity record endings across tabs", () => {
  const owner = `0x${"34".repeat(20)}`;
  const pending: LiquidityTransaction = {
    owner, hash: `0x${"34".repeat(32)}`, chainId: 4663, submittedAt: 5, status: "pending",
  };

  it("takes another tab's ending for the same hash over this tab's pending copy", () => {
    const { store } = stubBrowser();
    writeLiquidityTransaction(pending);
    store.set(key(owner), JSON.stringify({ ...pending, status: "dropped" }));
    expect(readLiquidityTransaction(owner)?.status).toBe("dropped");
  });

  it("lets a receipt-backed ending outrank an inferred one, and never the other way", () => {
    const { store } = stubBrowser();
    writeLiquidityTransaction({ ...pending, status: "replaced" });
    store.set(key(owner), JSON.stringify({ ...pending, status: "confirmed" }));
    expect(readLiquidityTransaction(owner)?.status).toBe("confirmed");
    store.set(key(owner), JSON.stringify({ ...pending, status: "replaced" }));
    expect(readLiquidityTransaction(owner)?.status).toBe("confirmed");
    store.set(key(owner), JSON.stringify(pending));
    expect(readLiquidityTransaction(owner)?.status).toBe("confirmed");
  });
});

describe("clearStuckLiquidityTransaction", () => {
  const owner = `0x${"56".repeat(20)}`;
  const row: LiquidityTransaction = {
    owner, hash: `0x${"56".repeat(32)}`, chainId: 4663, submittedAt: 1_000, status: "pending",
  };

  it("refuses before the record has been pending for the stuck time", () => {
    writeLiquidityTransaction(row);
    expect(clearStuckLiquidityTransaction(owner, row.hash, row.submittedAt + LIQUIDITY_STUCK_AFTER_MS - 1)).toBe(false);
    expect(readLiquidityTransaction(owner)?.status).toBe("pending");
  });

  it("refuses a hash other than the pending one, so a stale click cannot clear a newer send", () => {
    writeLiquidityTransaction(row);
    const other = `0x${"78".repeat(32)}`;
    expect(clearStuckLiquidityTransaction(owner, other, row.submittedAt + LIQUIDITY_STUCK_AFTER_MS)).toBe(false);
    expect(readLiquidityTransaction(owner)?.status).toBe("pending");
  });

  it("refuses a record that already ended", () => {
    writeLiquidityTransaction({ ...row, status: "confirmed" });
    expect(clearStuckLiquidityTransaction(owner, row.hash, row.submittedAt + LIQUIDITY_STUCK_AFTER_MS)).toBe(false);
    expect(readLiquidityTransaction(owner)?.status).toBe("confirmed");
  });

  it("ends a stuck record as cleared, which stops it blocking sends", () => {
    writeLiquidityTransaction(row);
    expect(clearStuckLiquidityTransaction(owner, row.hash, row.submittedAt + LIQUIDITY_STUCK_AFTER_MS)).toBe(true);
    expect(readLiquidityTransaction(owner)?.status).toBe("cleared");
  });
});
