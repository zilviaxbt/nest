import { afterEach, describe, expect, it, vi } from "vitest";
import { readLiquidityTransaction, writeLiquidityTransaction } from "./pending";

afterEach(() => vi.unstubAllGlobals());

describe("liquidity pending recovery", () => {
  it("restores a pending transaction from browser storage without expiring it", () => {
    const owner = `0x${"ab".repeat(20)}`;
    const row = { owner, hash: `0x${"ab".repeat(32)}`, chainId: 4663, submittedAt: 1, status: "pending" };
    const localStorage = { getItem: vi.fn(() => JSON.stringify(row)), setItem: vi.fn() };
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { localStorage, dispatchEvent });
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
