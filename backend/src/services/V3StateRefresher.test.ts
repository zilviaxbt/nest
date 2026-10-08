import { afterEach, describe, expect, it, vi } from "vitest";

import type { Contracts } from "../chain";
import type { IChainClient, IRepositories } from "../interfaces";
import { makeEnv, NoopLogger } from "../test/kit";
import type { Pair, PairVersion } from "../types";
import { V3StateRefresher } from "./V3StateRefresher";

/**
 * V3 has no Sync event, so a V3 pool's stored balances (its reserve0/reserve1,
 * which TVL and the LP list read) move only when this refresher re-reads them.
 * Over the real SQLite adapter, it must:
 *  - pick the V3 pools that are trading, wherever they sit in creation order.
 *    It used to choose among the newest-created pairs of any version, and on
 *    production (2026-10-07) more than 10,000 pairs were created after every
 *    established V3 pool, so none of them was ever re-read: PIPEDOG showed
 *    2,090 WETH against 1,228 on-chain, musebook 131.5 against 1.4;
 *  - write only the pools whose state changed, so re-reading a window of
 *    mostly quiet pools adds no write churn.
 */

const WETH = "0x000000000000000000000000000000000000beef";
const NOW = 1_791_400_000;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const e18 = (n: bigint) => n * 10n ** 18n;

function pool(address: string, version: PairVersion, createdBlock: number, lastTs: number, over: Partial<Pair> = {}): Pair {
  return {
    address,
    token0: addr(0x7000_0000 + createdBlock),
    token1: WETH,
    factory: addr(0xfac),
    createdBlock,
    reserve0: "1",
    reserve1: "1",
    version,
    sqrtPriceX96: "1",
    feeTier: version === "v2" ? 3000 : 10_000,
    lastBlock: createdBlock,
    lastTs,
    ...over,
  };
}

interface PoolState {
  sqrt: bigint;
  balances: Record<string, bigint>;
}

/** The refresher's three reads per pool, answered from `state`; `reads` records the pools read. */
function chain(state: Record<string, PoolState>) {
  const reads: string[] = [];
  const contracts = {
    getSqrtPriceX96: async (address: string) => {
      reads.push(address);
      return state[address]?.sqrt ?? 0n;
    },
    getBalanceOf: async (token: string, address: string) => state[address]?.balances[token] ?? 0n,
  } as unknown as Contracts;
  return { contracts, reads };
}

/** One refresh pass. start() also schedules the timed passes; fake timers keep them from firing. */
async function onePass(repos: IRepositories, contracts: Contracts, maxPools: number): Promise<void> {
  vi.useFakeTimers();
  const client = { getBlockNumber: async () => 0 } as unknown as IChainClient;
  const refresher = new V3StateRefresher(repos.pairs, contracts, 20_000, maxPools, client, repos.meta, new NoopLogger());
  await refresher.start();
  await (refresher as unknown as { refresh(): Promise<void> }).refresh();
  await refresher.stop();
}

describe("V3StateRefresher", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("re-reads an established V3 pool that is trading, however many pairs were created after it", async () => {
    const { repos } = makeEnv();
    // Created first and trading now, with balances stored at discovery.
    const established = addr(0xe57ab);
    await repos.pairs.upsert(pool(established, "v3", 1, NOW));
    // More newer pairs than the old bounded scan read (max(maxPools × 20, 2000)):
    // a few idle V3 pools, the rest V2.
    for (let i = 0; i < 2_000; i++) {
      await repos.pairs.upsert(pool(addr(0x10_000 + i), i < 5 ? "v3" : "v2", 1_000 + i, NOW - 3_600 - i));
    }
    const { contracts, reads } = chain({
      [established]: { sqrt: 79n, balances: { [addr(0x7000_0001)]: e18(5n), [WETH]: e18(1_228n) } },
    });

    await onePass(repos, contracts, 1);

    expect(reads).toEqual([established]);
    expect(await repos.pairs.get(established)).toMatchObject({
      sqrtPriceX96: "79",
      reserve0: e18(5n).toString(),
      reserve1: e18(1_228n).toString(),
      // The refresh leaves the pool's activity markers alone.
      lastBlock: 1,
      lastTs: NOW,
    });
  });

  it("writes only the pools whose state changed since they were stored", async () => {
    const { repos } = makeEnv();
    const quiet = addr(0xa1);
    const traded = addr(0xa2);
    const stored = { sqrtPriceX96: "79", reserve0: e18(5n).toString(), reserve1: e18(7n).toString() };
    await repos.pairs.upsert(pool(quiet, "v3", 10, NOW, stored));
    await repos.pairs.upsert(pool(traded, "v3", 11, NOW - 1, stored));
    const { contracts, reads } = chain({
      [quiet]: { sqrt: 79n, balances: { [addr(0x7000_000a)]: e18(5n), [WETH]: e18(7n) } },
      [traded]: { sqrt: 80n, balances: { [addr(0x7000_000b)]: e18(4n), [WETH]: e18(9n) } },
    });
    const writes = vi.spyOn(repos.pairs, "updateV3State");

    await onePass(repos, contracts, 10);

    expect(reads).toEqual([quiet, traded]);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledWith(traded, "80", e18(4n).toString(), e18(9n).toString(), 11, NOW - 1);
    expect(await repos.pairs.get(quiet)).toMatchObject(stored);
  });
});
