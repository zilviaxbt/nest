import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPendingSwap, readPendingSwap, writePendingSwap, type PendingSwapExecution } from "./execution-recovery";

const WALLET = "0x1111111111111111111111111111111111111111";
const record = (id: string): PendingSwapExecution => ({ walletAddress: WALLET, quoteId: `quote-${id}`, quote: null,
  swapId: `swap-${id}`, planId: null });
beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } });
});
afterEach(() => vi.unstubAllGlobals());
describe("pending swap storage across tabs", () => {
  it("does not let a stale terminal tab clear or overwrite a newer swap", () => {
    const first = record("first"); expect(writePendingSwap(first)).toBe(true);
    const stale = readPendingSwap(WALLET)!;
    clearPendingSwap(WALLET, first);
    const second = record("second"); expect(writePendingSwap(second)).toBe(true);
    clearPendingSwap(WALLET, stale);
    expect(writePendingSwap(stale)).toBe(false);
    expect(readPendingSwap(WALLET)?.swapId).toBe(second.swapId);
  });
  it("does not erase a newer action revision within the same swap", () => {
    const first = record("first"); writePendingSwap(first);
    const stale = readPendingSwap(WALLET)!;
    first.sourceHash = `0x${"ab".repeat(32)}`;
    expect(writePendingSwap(first)).toBe(true);
    clearPendingSwap(WALLET, stale);
    expect(writePendingSwap(stale)).toBe(false);
    expect(readPendingSwap(WALLET)?.sourceHash).toBe(first.sourceHash);
  });
});
