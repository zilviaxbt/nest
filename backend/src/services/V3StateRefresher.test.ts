import { afterEach, describe, expect, it, vi } from "vitest";

import type { Contracts } from "../chain";
import {
  DEX_LIVE_LAG_RESUME_BLOCKS,
  dexLiveLagGateStatus,
  isDexLiveTailBehind,
  META_DEX_LAST_BLOCK,
  resetLiveLagGateForTests,
} from "../indexer/dexLivePriority";
import { LIVE_WARMUP_BLOCKS } from "../indexer/LogPoller";
import type { IChainClient, IRepositories } from "../interfaces";
import { makeEnv, NoopLogger } from "../test/kit";
import type { Pair, PairVersion } from "../types";
import { DEEP_PASS_EVERY, V3StateRefresher } from "./V3StateRefresher";

/**
 * V3 has no Sync event, so a V3 pool's stored balances (its reserve0/reserve1,
 * which TVL and the LP list read) move only when this refresher re-reads them.
 * Over the real SQLite adapter, it must:
 *  - pick the V3 pools that are trading, wherever they sit in creation order.
 *    It used to choose among the newest-created pairs of any version, and on
 *    production (2026-10-07) more than 10,000 pairs were created after every
 *    established V3 pool, so none of them was ever re-read: PIPEDOG showed
 *    2,090 WETH against 1,228 on-chain, musebook 131.5 against 1.4;
 *  - also re-read the deepest stored V3 pools, which is what corrects a pool
 *    whose last swap reached the DB through gap replay: that swap carries an
 *    old timestamp, so the pool never enters the recency window;
 *  - write only the pools whose state changed, so re-reading a window of
 *    mostly quiet pools adds no write churn;
 *  - read nothing while the chain head is behind the DEX watermark, because
 *    an endpoint that far back answers with state older than the stored one,
 *    and write nothing read once the endpoint answering falls behind it
 *    mid-pass;
 *  - run no pass while the shared sticky live-lag gate holds the other jobs.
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

/**
 * `passes` refresh passes on one refresher, the chain head at `head` (or
 * whatever `client` reports). start() also schedules the timed passes; fake
 * timers keep them from firing.
 */
async function run(
  repos: IRepositories,
  contracts: Contracts,
  maxPools: number,
  opts: { passes?: number; head?: number; client?: IChainClient } = {},
) {
  vi.useFakeTimers();
  const client = opts.client ?? ({ getBlockNumber: async () => opts.head ?? 0 } as unknown as IChainClient);
  const refresher = new V3StateRefresher(repos.pairs, contracts, 20_000, maxPools, client, repos.meta, new NoopLogger(), WETH);
  await refresher.start();
  for (let i = 0; i < (opts.passes ?? 1); i++) {
    await (refresher as unknown as { refresh(): Promise<void> }).refresh();
  }
  await refresher.stop();
}

describe("V3StateRefresher", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetLiveLagGateForTests();
  });

  it("re-reads an established V3 pool that is trading, however many pairs were created after it", async () => {
    const { repos } = makeEnv();
    // Created first and trading now, with balances stored at discovery.
    const established = addr(0xe57ab);
    await repos.pairs.upsert(pool(established, "v3", 1, NOW));
    // More newer pairs than the old bounded scan read (max(maxPools × 20, 2000)):
    // a few idle V3 pools holding no WETH, the rest V2.
    for (let i = 0; i < 2_000; i++) {
      await repos.pairs.upsert(pool(addr(0x10_000 + i), i < 5 ? "v3" : "v2", 1_000 + i, NOW - 3_600 - i, { reserve1: "0" }));
    }
    const { contracts, reads } = chain({
      [established]: { sqrt: 79n, balances: { [addr(0x7000_0001)]: e18(5n), [WETH]: e18(1_228n) } },
    });

    await run(repos, contracts, 1);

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

  it("re-reads the deepest stored V3 pools too, so a pool whose last swap was replayed is corrected", async () => {
    const { repos } = makeEnv();
    // Its LP pulled the liquidity inside a range the live tail skipped. Replay
    // wrote only the price of its last swap (V3 has no Sync), at that swap's
    // block and old timestamp, so its 60 WETH stayed as read before the range.
    const replayed = addr(0x5151);
    await repos.pairs.upsert(pool(replayed, "v3", 1, NOW - 86_400, { reserve1: e18(60n).toString(), lastBlock: 650 }));
    // More pools traded since than the recency window holds.
    const busy = Array.from({ length: 12 }, (_, i) => addr(0x9000 + i));
    for (const [i, address] of busy.entries()) {
      await repos.pairs.upsert(pool(address, "v3", 100 + i, NOW - i, { reserve1: e18(1n).toString() }));
    }
    // On-chain, the replayed pool holds nothing.
    const { contracts, reads } = chain({ [replayed]: { sqrt: 1n, balances: {} } });

    await run(repos, contracts, 10);

    expect(reads.slice(0, 10)).toEqual(busy.slice(0, 10));
    expect(reads).toContain(replayed);
    expect(await repos.pairs.get(replayed)).toMatchObject({ reserve0: "0", reserve1: "0", lastBlock: 650, lastTs: NOW - 86_400 });
  });

  it("reads the deepest stored pools on the first pass and every third pass after, ranked by WETH", async () => {
    const { repos } = makeEnv();
    await repos.pairs.upsert(pool(addr(0xa1), "v3", 10, NOW));
    const deep = vi.spyOn(repos.pairs, "listDeepestByQuote");

    await run(repos, chain({}).contracts, 10, { passes: 2 * DEEP_PASS_EVERY + 1 });

    expect(deep).toHaveBeenCalledTimes(3);
    expect(deep).toHaveBeenCalledWith("v3", WETH, 10);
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

    await run(repos, contracts, 10);

    // Both pools are in the window and among the deepest: each is read once.
    expect(reads).toEqual([quiet, traded]);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledWith(traded, "80", e18(4n).toString(), e18(9n).toString(), 11, NOW - 1);
    expect(await repos.pairs.get(quiet)).toMatchObject(stored);
  });

  it("reads nothing while the chain head is behind the DEX watermark, and resumes once it is not", async () => {
    // The breaker can be on a node whose head is below the watermark: back on a
    // reachable primary while the fallback fails, or a restart onto a node still
    // catching up. That node's slot0 and balances are older than the stored
    // ones, and the write guard admits them because it is handed the pool's own
    // last_block. The lag check alone saw 0 there, since lag is clamped at 0.
    const { repos } = makeEnv();
    const current = addr(0xabc);
    const stored = { sqrtPriceX96: "200", reserve0: "0", reserve1: e18(50n).toString(), lastBlock: 9_990 };
    await repos.pairs.upsert(pool(current, "v3", 9_000, NOW, stored));
    await repos.meta.setNumber(META_DEX_LAST_BLOCK, 10_000);
    const { contracts, reads } = chain({ [current]: { sqrt: 100n, balances: { [WETH]: e18(80n) } } });

    await run(repos, contracts, 10, { head: 9_000 });
    expect(reads).toEqual([]);
    expect(await repos.pairs.get(current)).toMatchObject(stored);

    await run(repos, contracts, 10, { head: 10_040 });
    expect(reads).toEqual([current]);
    expect(await repos.pairs.get(current)).toMatchObject({ sqrtPriceX96: "100", reserve1: e18(80n).toString(), lastBlock: 9_990 });
  });

  it("writes nothing read once the endpoint answering falls behind the watermark mid-pass", async () => {
    // The pass starts on an endpoint at 10,040, the fallback. From the second
    // pool on, every call reaches a node at 9,000 that the breaker went back to
    // on reachability while the fallback was failing, and its state is older
    // than the stored one. Checked only when the pass started, the refresher
    // wrote that node's slot0 and balances over pools 2 and 3, and later passes
    // skipped (head below the watermark), so they stayed until the node caught up.
    const { repos } = makeEnv();
    await repos.meta.setNumber(META_DEX_LAST_BLOCK, 10_000);
    const pools = [addr(0xa1), addr(0xa2), addr(0xa3)];
    const stored = { sqrtPriceX96: "200", reserve0: "0", reserve1: e18(50n).toString(), lastBlock: 9_990 };
    for (const [i, address] of pools.entries()) {
      await repos.pairs.upsert(pool(address, "v3", 9_000 + i, NOW - i, stored));
    }
    const lagging = { head: 9_000, sqrt: 100n, weth: 80n };
    let endpoint = { head: 10_040, sqrt: 200n, weth: 50n };
    let switched = false;
    const client = { getBlockNumber: async () => endpoint.head } as unknown as IChainClient;
    const contracts = {
      getSqrtPriceX96: async (address: string) => {
        if (address === pools[1] && !switched) {
          switched = true;
          endpoint = lagging;
        }
        return endpoint.sqrt;
      },
      getBalanceOf: async (token: string) => (token === WETH ? e18(endpoint.weth) : 0n),
    } as unknown as Contracts;
    const state = async () =>
      Promise.all(
        pools.map(async (a) => {
          const p = await repos.pairs.get(a);
          return [p?.sqrtPriceX96, p?.reserve1];
        }),
      );

    await run(repos, contracts, 10, { client });
    expect(await state()).toEqual(pools.map(() => ["200", e18(50n).toString()]));

    // An endpoint past the watermark again: the next pass writes what it reads.
    endpoint = { head: 10_060, sqrt: 300n, weth: 60n };
    await run(repos, contracts, 10, { client });
    expect(await state()).toEqual(pools.map(() => ["300", e18(60n).toString()]));
  });

  it("runs no pass, deep pass included, while the shared live-lag gate holds", async () => {
    // A skip-ahead leaves the tail LIVE_WARMUP_BLOCKS + 40 confirmations (440)
    // behind: under the 500 yield line, above the 350 the sticky gate waits for
    // before it releases every other gated job. Looking at the lag alone, the
    // refresher ran its window, its deep pass's table scan and their reads
    // inside that catch-up.
    const { repos } = makeEnv();
    const W = 100_000;
    await repos.meta.setNumber(META_DEX_LAST_BLOCK, W);
    await repos.pairs.upsert(pool(addr(0xa1), "v3", 10, NOW));
    let head = W + 1_600;
    const client = { getBlockNumber: async () => head } as unknown as IChainClient;
    expect(await isDexLiveTailBehind(client, repos.meta)).toBe(true);
    head = W + LIVE_WARMUP_BLOCKS + 40;
    const recent = vi.spyOn(repos.pairs, "listRecentlyActive");
    const deep = vi.spyOn(repos.pairs, "listDeepestByQuote");
    const { contracts, reads } = chain({});

    await run(repos, contracts, 10, { client });
    expect(recent).not.toHaveBeenCalled();
    expect(deep).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(dexLiveLagGateStatus().suppressed).toBe(true);

    // Back to the resume line: the gate releases and the pass runs, deep pass first.
    head = W + DEX_LIVE_LAG_RESUME_BLOCKS;
    await run(repos, contracts, 10, { client });
    expect(recent).toHaveBeenCalledTimes(1);
    expect(deep).toHaveBeenCalledTimes(1);
    expect(reads).toEqual([addr(0xa1)]);
    expect(dexLiveLagGateStatus().suppressed).toBe(false);
  });
});
