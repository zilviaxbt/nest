import { afterEach, describe, expect, it, vi } from "vitest";

import type { Pair } from "../types";
import { PairService } from "./PairService";

/**
 * Regression cover for the pair-row cache.
 *
 * `ensure` used to SELECT on EVERY event — the `pending` map only deduped
 * in-flight CHAIN fetches, so a hot pair cost one repo read per Sync/Swap. The
 * cache is positive-only with a short TTL: pairs are never deleted, so a cached
 * row can never be a ghost; the TTL merely bounds staleness of mutable fields.
 * These cases pin: repo silence inside the TTL, refresh after it, the lazy
 * chain-fetch path still resolving unknown pools, and `ensureMany` treating a
 * cached entry — even an expired one — as proof of existence.
 */

const ADDR = "0xaaaa000000000000000000000000000000000000";
const T0 = 1_700_000_000_000; // an arbitrary wall-clock origin for Date.now

function row(address: string): Pair {
  return {
    address,
    token0: "0x1111000000000000000000000000000000000000",
    token1: "0x2222000000000000000000000000000000000000",
    factory: "0xfac0000000000000000000000000000000000000",
    createdBlock: 1,
    reserve0: "10",
    reserve1: "20",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 1,
    lastTs: 1_700_000_000,
  };
}

/** A PairService over counting fakes, with Date.now pinned to a mutable clock. */
function harness(opts?: {
  seed?: Pair[];
  poolStateFails?: boolean;
  /** Scripted failure per getPoolState call (1-based); return undefined to succeed. */
  failWith?: (call: number) => Error | undefined;
}) {
  const store = new Map<string, Pair>((opts?.seed ?? []).map((p) => [p.address, p]));
  const counts = { get: 0, poolState: 0 };
  const noop = () => {};

  const service = new PairService(
    {
      get: async (a: string) => {
        counts.get += 1;
        return store.get(a);
      },
      upsert: async (p: Pair) => {
        store.set(p.address, p);
      },
    } as never,
    { ensure: async () => {} } as never,
    {
      getPoolState: async () => {
        counts.poolState += 1;
        if (opts?.poolStateFails) throw new Error("execution reverted");
        const scripted = opts?.failWith?.(counts.poolState);
        if (scripted) throw scripted;
        return {
          version: "v2",
          token0: "0x1111000000000000000000000000000000000000",
          token1: "0x2222000000000000000000000000000000000000",
          factory: "0xfac0000000000000000000000000000000000000",
          reserve0: 10n,
          reserve1: 20n,
          sqrtPriceX96: null,
          feeTier: 3000,
        };
      },
      poolRegistration: async () => ({ status: "registered" }),
    } as never,
    { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
    { trustedFactories: ["0xfac0000000000000000000000000000000000000"], mode: "observe" },
  );
  return { service, counts, store };
}

/** The wrapped shape HttpChainClient rethrows after transport-retry exhaustion. */
function transportError(): Error {
  return new Error('RPC "call" failed after 9 attempt(s): socket hang up');
}

describe("PairService pair-row cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Pin Date.now to a controllable clock; TTL expiry is then explicit. */
  function clock() {
    let now = T0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    return { advance: (ms: number) => (now += ms) };
  }

  it("serves repeat ensures from cache without a repo hit inside the TTL", async () => {
    clock();
    const { service, counts } = harness({ seed: [row(ADDR)] });

    const first = await service.ensure(ADDR, 100, 1);
    const second = await service.ensure(ADDR, 101, 2);

    expect(first?.address).toBe(ADDR);
    expect(second).toBe(first); // the very same cached object
    expect(counts.get).toBe(1);
    expect(counts.poolState).toBe(0);
  });

  it("refreshes from the repo once the TTL has passed", async () => {
    const { advance } = clock();
    const { service, counts } = harness({ seed: [row(ADDR)] });

    await service.ensure(ADDR, 100, 1);
    advance(6_000); // past the 5s TTL
    await service.ensure(ADDR, 101, 2);

    expect(counts.get).toBe(2);
  });

  it("still resolves unknown pairs from chain, then serves them from cache", async () => {
    clock();
    const { service, counts, store } = harness();

    const fetched = await service.ensure(ADDR, 100, 1);
    expect(fetched?.address).toBe(ADDR);
    expect(counts.poolState).toBe(1);
    expect(store.has(ADDR)).toBe(true); // persisted via upsert

    // The fetch write-through populated the cache: no further repo traffic.
    await service.ensure(ADDR, 101, 2);
    expect(counts.get).toBe(1);
    expect(counts.poolState).toBe(1);
  });

  it("does not cache failures — a reverting pool stays undefined, not retried", async () => {
    clock();
    const { service, counts } = harness({ poolStateFails: true });

    expect(await service.ensure(ADDR, 100, 1)).toBeUndefined();
    expect(await service.ensure(ADDR, 101, 2)).toBeUndefined();
    // The `failed` map short-circuits before both the cache and the repo.
    expect(counts.poolState).toBe(1);
  });

  it("lets ensureMany trust even an expired cache entry as proof of existence", async () => {
    const { advance } = clock();
    const { service, counts } = harness({ seed: [row(ADDR)] });

    await service.ensure(ADDR, 100, 1); // populates the cache
    advance(6_000); // entry is now TTL-expired — but pairs are never deleted

    await service.ensureMany([ADDR], 101, 2, 4);
    expect(counts.get).toBe(1); // no existence re-check
    expect(counts.poolState).toBe(0);
  });
});

/**
 * Audit finding: a TRANSIENT RPC error used to blacklist a pool in-memory
 * forever ("skipping future attempts"), silently dropping all of its swaps
 * until restart. Only a deterministic revert proves "not a real pair" —
 * transport failures must cool down and re-attempt on a later sighting.
 */
describe("PairService resolution-failure classification", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function clock() {
    let now = T0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    return { advance: (ms: number) => (now += ms) };
  }

  it("cools down after a transport failure instead of blacklisting, then heals", async () => {
    const { advance } = clock();
    // First call: transport failure. Second call (after the cooldown): success.
    const { service, counts, store } = harness({
      failWith: (call) => (call === 1 ? transportError() : undefined),
    });

    expect(await service.ensure(ADDR, 100, 1)).toBeUndefined();
    // Inside the cooldown: no chain re-attempt, swaps for this pool skip quietly.
    expect(await service.ensure(ADDR, 101, 2)).toBeUndefined();
    expect(counts.poolState).toBe(1);

    // Past the 30s base cooldown the next sighting re-resolves — and heals.
    advance(31_000);
    const pair = await service.ensure(ADDR, 102, 3);
    expect(pair?.address).toBe(ADDR);
    expect(store.has(ADDR)).toBe(true);
    expect(counts.poolState).toBe(2);

    // Fully recovered: subsequent sightings are served from cache, not chain.
    expect(await service.ensure(ADDR, 103, 4)).toBe(pair);
    expect(counts.poolState).toBe(2);
  });

  it("doubles the cooldown on repeated transport failures", async () => {
    const { advance } = clock();
    const { service, counts } = harness({ failWith: () => transportError() });

    await service.ensure(ADDR, 100, 1); // attempt 1 → 30s cooldown
    advance(31_000);
    await service.ensure(ADDR, 101, 2); // attempt 2 → 60s cooldown
    expect(counts.poolState).toBe(2);

    advance(31_000); // only 31s into the 60s cooldown: still blocked
    await service.ensure(ADDR, 102, 3);
    expect(counts.poolState).toBe(2);

    advance(30_000); // past the doubled cooldown: re-attempts
    await service.ensure(ADDR, 103, 4);
    expect(counts.poolState).toBe(3);
  });

  it("gives up only after the transient retry budget (8 attempts) is exhausted", async () => {
    const { advance } = clock();
    const { service, counts } = harness({ failWith: () => transportError() });

    // Burn the whole budget, jumping far past every escalating cooldown.
    for (let i = 0; i < 8; i++) {
      await service.ensure(ADDR, 100 + i, i);
      advance(11 * 60_000); // > the 10min cooldown cap
    }
    expect(counts.poolState).toBe(8);

    // Budget spent: permanently skipped for this process, even after any wait.
    advance(24 * 60 * 60_000);
    expect(await service.ensure(ADDR, 999, 999)).toBeUndefined();
    expect(counts.poolState).toBe(8);
  });

  it("blacklists a deterministic revert immediately and forever", async () => {
    const { advance } = clock();
    const { service, counts } = harness({ poolStateFails: true });

    expect(await service.ensure(ADDR, 100, 1)).toBeUndefined();
    advance(24 * 60 * 60_000); // no cooldown ever reopens a proven non-pair
    expect(await service.ensure(ADDR, 101, 2)).toBeUndefined();
    expect(counts.poolState).toBe(1);
  });

  it("ensureMany honors the cooldown and re-attempts after it lapses", async () => {
    const { advance } = clock();
    const { service, counts, store } = harness({
      failWith: (call) => (call === 1 ? transportError() : undefined),
    });

    await service.ensureMany([ADDR], 100, 1, 4); // transport failure → cooldown
    await service.ensureMany([ADDR], 101, 2, 4); // inside cooldown → skipped
    expect(counts.poolState).toBe(1);

    advance(31_000);
    await service.ensureMany([ADDR], 102, 3, 4); // cooldown lapsed → healed
    expect(counts.poolState).toBe(2);
    expect(store.has(ADDR)).toBe(true);
  });
});

describe("PairService.knownAmong (bulk existence check for history walks)", () => {
  const CACHED = "0xcccc000000000000000000000000000000000000";
  const STORED = "0xdddd000000000000000000000000000000000000";
  const ABSENT = "0xeeee000000000000000000000000000000000000";

  it("answers from the cache, reads only the misses in one batch, and caches nothing it read", async () => {
    const store = new Map<string, Pair>([
      [CACHED, row(CACHED)],
      [STORED, row(STORED)],
    ]);
    const batches: string[][] = [];
    let gets = 0;
    const noop = () => {};
    const service = new PairService(
      {
        get: async (a: string) => {
          gets += 1;
          return store.get(a);
        },
        getMany: async (addrs: string[]) => {
          batches.push(addrs);
          return new Map(addrs.filter((a) => store.has(a)).map((a) => [a, store.get(a) as Pair]));
        },
      } as never,
      { ensure: async () => {} } as never,
      {} as never,
      { child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } as never,
      { trustedFactories: [], mode: "observe" },
    );
    await service.getKnown(CACHED); // warms the cache
    gets = 0;

    const known = await service.knownAmong([CACHED, STORED.toUpperCase().replace("0X", "0x"), ABSENT, STORED]);
    expect([...known].sort()).toEqual([CACHED, STORED]);
    expect(batches).toEqual([[STORED, ABSENT]]);

    // STORED was read but not cached: the next lookup still goes to the repo.
    await service.getKnown(STORED);
    expect(gets).toBe(1);
  });
});
