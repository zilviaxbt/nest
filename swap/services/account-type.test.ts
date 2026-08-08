import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The cache in account-type.ts expires entries by timestamp but, before this
 * test existed, never removed them: a stale entry was skipped on read and then
 * kept its memory for the life of the process. Every swap quote calls
 * `isSmartAccount`, so the map gained one entry per unique wallet forever.
 *
 * These tests pin the bound. They drive the module through its real entry
 * point with a stubbed RPC client, then read the cache's effect through
 * observable behaviour (how many RPC reads happen), since the map itself is
 * module-private by design.
 */

const getBytecode = vi.fn(async () => undefined);

vi.mock("../rpc/rpc-clients", () => ({
  getRpcClient: () => ({ getBytecode }),
}));

vi.mock("../observability/logger", () => ({
  swapLogger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
}));

const { isSmartAccount, resetAccountTypeCache } = await import("./account-type");

function wallet(i: number): `0x${string}` {
  return `0x${i.toString(16).padStart(40, "0")}` as `0x${string}`;
}

afterEach(() => {
  resetAccountTypeCache();
  getBytecode.mockClear();
  vi.useRealTimers();
});

describe("isSmartAccount cache", () => {
  it("serves a repeat lookup from cache instead of the RPC", async () => {
    await isSmartAccount(1, wallet(1));
    await isSmartAccount(1, wallet(1));
    expect(getBytecode).toHaveBeenCalledTimes(1);
  });

  it("stays bounded when far more wallets than the cap pass through", async () => {
    // 6000 distinct wallets against a 5000 cap. Before the fix this map simply
    // grew; the observable consequence is below.
    for (let i = 0; i < 6000; i++) await isSmartAccount(1, wallet(i));
    expect(getBytecode).toHaveBeenCalledTimes(6000);

    // Eviction drops oldest-inserted first, so the most recent wallet must
    // still be cached — proving we trimmed rather than cleared.
    getBytecode.mockClear();
    await isSmartAccount(1, wallet(5999));
    expect(getBytecode).toHaveBeenCalledTimes(0);

    // And an early wallet must have been evicted, proving the bound is real.
    await isSmartAccount(1, wallet(0));
    expect(getBytecode).toHaveBeenCalledTimes(1);
  });

  it("re-reads once an entry's TTL has passed", async () => {
    vi.useFakeTimers();
    await isSmartAccount(1, wallet(7));
    expect(getBytecode).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_001);
    await isSmartAccount(1, wallet(7));
    expect(getBytecode).toHaveBeenCalledTimes(2);
  });

  it("keys by chain, so the same address on two chains is two entries", async () => {
    await isSmartAccount(1, wallet(9));
    await isSmartAccount(4663, wallet(9));
    expect(getBytecode).toHaveBeenCalledTimes(2);
  });
});
