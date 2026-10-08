import { describe, expect, it } from "vitest";

import type { PairWindowStats, TokenListingRow } from "../../interfaces";
import { makeEnv } from "../../test/kit";
import type { Pair, Swap } from "../../types";

/**
 * Contract tests over the real SQLite backend (in-memory, through the same
 * async adapter production uses) for the two pieces gap replay leans on:
 *
 *  - `swaps.insertMany` must report exactly the ids that were genuinely
 *    inserted — that report is what keeps a replayed range from double-counting
 *    volume into the additive rollups (SwapIndexer feeds them only these);
 *  - `ingestGaps` must key rows by (from_block, to_block), collapse duplicate
 *    records, and persist `advance` re-keying so restarts resume mid-gap.
 */

function swap(id: string): Swap {
  const [block, logIndex] = id.split("-").map(Number);
  return {
    id,
    pair: "0xpool000000000000000000000000000000000000",
    block,
    ts: 1_700_000_000 + block,
    txHash: `0xtx${id}`,
    logIndex,
    sender: "0xsend000000000000000000000000000000000000",
    recipient: "0xrecv000000000000000000000000000000000000",
    amount0In: "1",
    amount1In: "0",
    amount0Out: "0",
    amount1Out: "2",
    price: 1,
    priceUsd: 1,
    amountNative: 1,
    amountUsd: 1,
  };
}

describe("swaps.insertMany new-row reporting (SQLite)", () => {
  it("returns only the ids the PK did not already hold", async () => {
    const { repos } = makeEnv();

    expect(await repos.swaps.insertMany([swap("1-0"), swap("1-1")])).toEqual(["1-0", "1-1"]);
    // Re-sending 1-1 (a replayed range overlapping live data) reports only 1-2.
    expect(await repos.swaps.insertMany([swap("1-1"), swap("1-2")])).toEqual(["1-2"]);
    expect(await repos.swaps.count()).toBe(3);
  });

  it("returns an empty report for an empty batch", async () => {
    const { repos } = makeEnv();
    expect(await repos.swaps.insertMany([])).toEqual([]);
  });
});

describe("swapArchive.insertMany new-row reporting (SQLite)", () => {
  const archived = (txHash: string, logIndex: number) => ({
    txHash,
    logIndex,
    pair: "0xpool000000000000000000000000000000000000",
    trader: "0xrecv000000000000000000000000000000000000",
    side: "buy",
    amountUsd: 1,
    amountNative: 1,
    priceUsd: 1,
    ts: 1_700_000_000,
    block: 1,
  });

  it("returns only the (txHash, logIndex) keys the PK did not already hold", async () => {
    // Same contract as swaps.insertMany, keyed by the archive PK. It is what
    // keeps SwapArchiveBackfiller's boot-time hot-window re-walk from feeding
    // already-rolled-up rows into the additive trader rollup again.
    const { repos } = makeEnv();

    expect(await repos.swapArchive.insertMany([archived("0xa", 0), archived("0xa", 1)])).toEqual([
      { txHash: "0xa", logIndex: 0 },
      { txHash: "0xa", logIndex: 1 },
    ]);
    expect(await repos.swapArchive.insertMany([archived("0xa", 1), archived("0xb", 0)])).toEqual([
      { txHash: "0xb", logIndex: 0 },
    ]);
    expect(await repos.swapArchive.count()).toBe(3);
  });

  it("returns an empty report for an empty batch", async () => {
    const { repos } = makeEnv();
    expect(await repos.swapArchive.insertMany([])).toEqual([]);
  });
});

describe("candles.listRecent (SQLite)", () => {
  it("returns the newest N buckets in ascending order", async () => {
    const { repos } = makeEnv();
    await repos.candles.upsertMany(
      [10, 20, 30, 40, 50].map((t) => ({
        pair: "0xP",
        intervalSec: 60,
        time: t,
        open: 1,
        high: 1,
        low: 1,
        close: t,
        volume: 0,
      })),
    );

    // Newest 3 of 5 — a series read this way keeps advancing as buckets land,
    // unlike list(pair, interval, 0, now) + head slice (oldest-first).
    const rows = await repos.candles.listRecent("0xP", 60, 3);
    expect(rows.map((r) => r.time)).toEqual([30, 40, 50]);
    expect(rows.map((r) => r.close)).toEqual([30, 40, 50]);
  });
});

describe("candles.pruneOlderThanChunk (SQLite)", () => {
  it("deletes at most `limit` rows per call, restricted to the given intervals", async () => {
    const { repos } = makeEnv();
    const row = (intervalSec: number, time: number) => ({
      pair: "0xP",
      intervalSec,
      time,
      open: 1,
      high: 1,
      low: 1,
      close: 1,
      volume: 0,
    });
    await repos.candles.upsertMany([
      // Four fine rows past the cutoff…
      row(60, 10),
      row(60, 20),
      row(60, 30),
      row(60, 40),
      // …one coarse row past the cutoff and one fine row inside it.
      row(3_600, 10),
      row(60, 500),
    ]);

    // Chunked drain: full chunk, then the remainder, then done.
    expect(await repos.candles.pruneOlderThanChunk(100, 3, [60])).toBe(3);
    expect(await repos.candles.pruneOlderThanChunk(100, 3, [60])).toBe(1);
    expect(await repos.candles.pruneOlderThanChunk(100, 3, [60])).toBe(0);
    // The coarse bucket and the in-window fine bucket both survive.
    expect(await repos.candles.count()).toBe(2);
  });
});

describe("IRepositories.transaction (SQLite)", () => {
  it("commits the whole flush shape as one unit", async () => {
    const { repos } = makeEnv();

    await repos.transaction(async (tx) => {
      await tx.swaps.insertMany([swap("1-0"), swap("1-1")]);
      await tx.meta.setNumber("lastProcessedBlock", 1);
    });

    expect(await repos.swaps.count()).toBe(2);
    expect(await repos.meta.getNumber("lastProcessedBlock")).toBe(1);
  });

  it("rolls the swap insert back when a later write in the transaction fails", async () => {
    const { repos } = makeEnv();

    await expect(
      repos.transaction(async (tx) => {
        await tx.swaps.insertMany([swap("1-0")]);
        throw new Error("rollup write failed");
      }),
    ).rejects.toThrow("rollup write failed");

    // Nothing partial: the insert vanished with the failed transaction, so a
    // retry re-inserts (and re-reports the id as new — no rollup under-count).
    expect(await repos.swaps.count()).toBe(0);
    expect(await repos.swaps.insertMany([swap("1-0")])).toEqual(["1-0"]);
  });
});

describe("tokenListings.replaceAll (SQLite)", () => {
  const listing = (address: string, over: Partial<TokenListingRow> = {}): TokenListingRow => ({
    address,
    primaryPool: "0xpool000000000000000000000000000000000000",
    volume24hUsd: 10,
    volume24hNative: 1,
    txns24h: 5,
    priceChange24h: 0.25,
    liquidityUsd: 100,
    liquidityNative: null,
    pairCount: 1,
    lastTs: 50,
    updatedAt: 60,
    ...over,
  });

  it("applies the fresh set in place: survivors update, newcomers insert, stale keys die", async () => {
    // Mirrors the Postgres upsert + stale-key sweep (the DELETE-all +
    // reinsert is retired in both dialects — keep-in-sync rule).
    const { repos } = makeEnv();
    await repos.tokenListings.replaceAll([listing("0xAAA"), listing("0xBBB")]);
    await repos.tokenListings.replaceAll([listing("0xAAA", { txns24h: 42 }), listing("0xCCC")]);

    const rows = await repos.tokenListings.getMany(["0xaaa", "0xbbb", "0xccc"]);
    expect(rows.get("0xaaa")?.txns24h).toBe(42); // survivor updated in place
    expect(rows.has("0xbbb")).toBe(false); // left the fresh set — swept
    expect(rows.has("0xccc")).toBe(true); // newcomer inserted
    expect(await repos.tokenListings.count()).toBe(2);
  });

  it("keeps the previous snapshot intact when a refresh dies mid-write (reader atomicity)", async () => {
    const { repos } = makeEnv();
    await repos.tokenListings.replaceAll([listing("0xAAA"), listing("0xBBB")]);

    // Poison the SECOND row so the failure lands after 0xCCC already wrote
    // inside the refresh transaction (primaryPool.toLowerCase() throws).
    const poison = { ...listing("0xDDD"), primaryPool: undefined as unknown as string };
    await expect(repos.tokenListings.replaceAll([listing("0xCCC"), poison])).rejects.toThrow();

    // Nothing partial: 0xCCC vanished with the rolled-back refresh, and a
    // reader still sees exactly the previous snapshot — old or new, never a
    // half-refreshed mix.
    expect(await repos.tokenListings.count()).toBe(2);
    const rows = await repos.tokenListings.getMany(["0xaaa", "0xbbb", "0xccc", "0xddd"]);
    expect([...rows.keys()].sort()).toEqual(["0xaaa", "0xbbb"]);
  });

  it("an empty refresh empties the table", async () => {
    const { repos } = makeEnv();
    await repos.tokenListings.replaceAll([listing("0xAAA")]);
    await repos.tokenListings.replaceAll([]);
    expect(await repos.tokenListings.count()).toBe(0);
  });
});

describe("pairHourly.replaceMaterialized24h (SQLite)", () => {
  const stat = (pair: string, over: Partial<PairWindowStats> = {}): PairWindowStats => ({
    pair,
    volumeUsd: 10,
    volumeNative: 1,
    txCount: 3,
    priceOpen: 2,
    priceClose: 4,
    ...over,
  });

  it("keeps only the fresh pair set across refreshes (upsert + stale sweep)", async () => {
    const { repos } = makeEnv();
    await repos.pairHourly.replaceMaterialized24h([stat("0xa"), stat("0xb")]);
    await repos.pairHourly.replaceMaterialized24h([stat("0xa", { txCount: 9 }), stat("0xc")]);

    const map = await repos.pairHourly.materialized24h();
    expect([...map.keys()].sort()).toEqual(["0xa", "0xc"]);
    expect(map.get("0xa")?.txCount).toBe(9);
    expect(map.get("0xc")?.priceClose).toBe(4);
  });
});

describe("swaps.pairWindowStats open/close unit purity (SQLite)", () => {
  const PAIR = "0xpool000000000000000000000000000000000000";
  const priced = (id: string, ts: number, price: number | null, priceUsd: number | null): Swap => ({
    ...swap(id),
    ts,
    price,
    priceUsd,
  });

  it("takes open and close from the native price column, never a USD/native mix", async () => {
    const { repos } = makeEnv();
    // Open swap: USD pricer warm (both units known). Close swap: USD outage
    // (native ratio only). The old COALESCE(price_usd, price) returned
    // open=4000 (USD) against close=4 (native) — a nonsense −99.9% "change".
    await repos.swaps.insertMany([
      priced("1-0", 1_000, 2, 4_000),
      priced("2-0", 1_001, 4, null),
    ]);

    const { windows } = await repos.swaps.pairWindowStats(PAIR, [900, 900, 900, 900], true);
    for (const w of windows) {
      expect(w.openPrice).toBe(2);
      expect(w.closePrice).toBe(4);
    }
  });

  it("reports honest nulls when no swap in the window carries a native price", async () => {
    const { repos } = makeEnv();
    // A row with ONLY a USD price must not leak a foreign unit into the
    // native open/close — the ratio's other end may be native.
    await repos.swaps.insertMany([priced("3-0", 1_000, null, 4_000)]);

    const { windows } = await repos.swaps.pairWindowStats(PAIR, [900, 900, 900, 900], true);
    expect(windows[0].openPrice).toBeNull();
    expect(windows[0].closePrice).toBeNull();
  });
});

describe("pairs.listDeepestByQuote (SQLite)", () => {
  // V3StateRefresher's second pool choice: the deepest stored pools by their
  // WETH side, which is what the liquidity ranking reads for a WETH pair.
  const WETH = "0x000000000000000000000000000000000000beef";
  const OTHER = "0x00000000000000000000000000000000000000aa";
  const STABLE = "0x00000000000000000000000000000000000000bb";
  const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
  function pair(address: string, version: Pair["version"], token0: string, token1: string, reserve0: string, reserve1: string): Pair {
    return {
      address,
      token0,
      token1,
      factory: at(0xfac),
      createdBlock: 1,
      reserve0,
      reserve1,
      version,
      sqrtPriceX96: "1",
      feeTier: 3000,
      lastBlock: 1,
      lastTs: 1,
    };
  }

  it("ranks one version's pairs in the quote by that side's reserve as a number, on either side", async () => {
    const { repos } = makeEnv();
    // WETH reserves 9, 100, 10, 300 and 200; as text, "9" would rank first.
    await repos.pairs.upsert(pair(at(1), "v3", OTHER, WETH, "5", "9"));
    await repos.pairs.upsert(pair(at(2), "v3", WETH, OTHER, "100", "5"));
    await repos.pairs.upsert(pair(at(3), "v3", OTHER, WETH, "99999", "10"));
    await repos.pairs.upsert(pair(at(6), "v3", WETH, OTHER, "300", "2"));
    await repos.pairs.upsert(pair(at(7), "v3", OTHER, WETH, "9", "200"));
    // Another version, and a pool without the quote, however deep.
    await repos.pairs.upsert(pair(at(4), "v2", OTHER, WETH, "1", "1000"));
    await repos.pairs.upsert(pair(at(5), "v3", OTHER, STABLE, "100000", "100000"));

    const deepest = async (limit: number) =>
      (await repos.pairs.listDeepestByQuote("v3", WETH.toUpperCase().replace("0X", "0x"), limit)).map((p) => p.address);
    expect(await deepest(10)).toEqual([at(6), at(7), at(2), at(3), at(1)]);
    expect(await deepest(2)).toEqual([at(6), at(7)]);
  });
});

describe("ingestGaps (SQLite)", () => {
  it("round-trips a recorded gap, lowest range first", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 2_000, toBlock: 2_500, createdTs: 100 });
    await repos.ingestGaps.record({ fromBlock: 900, toBlock: 1_100, createdTs: 200 });

    expect(await repos.ingestGaps.list()).toEqual([
      { fromBlock: 900, toBlock: 1_100, createdTs: 200 },
      { fromBlock: 2_000, toBlock: 2_500, createdTs: 100 },
    ]);
    expect(await repos.ingestGaps.count()).toBe(2);
  });

  it("collapses a duplicate record of the same range (crash-replay path)", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 1 });
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 2 });

    expect(await repos.ingestGaps.count()).toBe(1);
    // First write wins — created_ts stays at the original skip time.
    expect((await repos.ingestGaps.list())[0].createdTs).toBe(1);
  });

  it("advance re-keys the row so later calls address the moved bound", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 400, createdTs: 1 });

    await repos.ingestGaps.advance(100, 400, 200);
    expect(await repos.ingestGaps.list()).toEqual([{ fromBlock: 200, toBlock: 400, createdTs: 1 }]);

    // The old key no longer matches anything…
    await repos.ingestGaps.delete(100, 400);
    expect(await repos.ingestGaps.count()).toBe(1);
    // …and the new one removes the drained gap.
    await repos.ingestGaps.delete(200, 400);
    expect(await repos.ingestGaps.count()).toBe(0);
  });

  it("park hides a row from list() but keeps it counted (still owed)", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 1 });
    await repos.ingestGaps.record({ fromBlock: 300, toBlock: 400, createdTs: 2 });

    await repos.ingestGaps.park(100, 200);

    // The drain loop no longer sees the poisoned range…
    expect(await repos.ingestGaps.list()).toEqual([{ fromBlock: 300, toBlock: 400, createdTs: 2 }]);
    // …but the row itself survives for operator re-queue.
    expect(await repos.ingestGaps.count()).toBe(2);
  });

  it("listAll serves pending AND parked rows with their status, lowest range first", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 300, toBlock: 400, createdTs: 2 });
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 1 });
    await repos.ingestGaps.park(100, 200);

    expect(await repos.ingestGaps.listAll()).toEqual([
      { fromBlock: 100, toBlock: 200, createdTs: 1, status: "parked" },
      { fromBlock: 300, toBlock: 400, createdTs: 2, status: "pending" },
    ]);
  });
});

describe("ingestGaps.summary (SQLite rollback path, same shape as Postgres)", () => {
  /**
   * The 2026-09-30 ledger in miniature: one old pending range below the
   * node's executed head, the 5.04M-block skip that straddles it, the 9,045
   * block skip wholly above it, and one August parked range.
   */
  const NODE_HEAD = 71_981_746;
  async function seed() {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 66_580_093, toBlock: 66_590_000, createdTs: 1 });
    await repos.ingestGaps.record({ fromBlock: 71_826_487, toBlock: 76_866_217, createdTs: 2 });
    await repos.ingestGaps.record({ fromBlock: 76_866_218, toBlock: 76_875_262, createdTs: 3 });
    await repos.ingestGaps.record({ fromBlock: 41_257_676, toBlock: 41_260_000, createdTs: 4 });
    await repos.ingestGaps.park(41_257_676, 41_260_000);
    return repos;
  }

  it("splits pending blocks at the node head, a straddling range at the boundary", async () => {
    const repos = await seed();
    expect(await repos.ingestGaps.summary(NODE_HEAD)).toEqual({
      pending: 3,
      parked: 1,
      pendingBlocks: 9_908 + 5_039_731 + 9_045,
      parkedBlocks: 2_325,
      oldestPendingFrom: 66_580_093,
      newestPendingTo: 76_875_262,
      // 9,908 from the old range + 71,826,487..71,981,746 of the straddler.
      drainableBlocks: 9_908 + 155_260,
      // 71,981,747..76,866,217 of the straddler + the whole 9,045 range.
      blockedBlocks: 4_884_471 + 9_045,
    });
  });

  it("drainable + blocked always equals pendingBlocks", async () => {
    const repos = await seed();
    for (const head of [0, 66_580_092, 66_580_093, 71_826_486, 71_826_487, NODE_HEAD, 76_866_217, 76_866_218, 80_000_000]) {
      const s = await repos.ingestGaps.summary(head);
      expect(s.drainableBlocks + s.blockedBlocks, `head ${head}`).toBe(s.pendingBlocks);
      expect(s.drainableBlocks, `head ${head}`).toBeGreaterThanOrEqual(0);
      expect(s.blockedBlocks, `head ${head}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("treats the head block itself as executed (to_block <= head drains, from_block > head waits)", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 200, createdTs: 1 });
    await repos.ingestGaps.record({ fromBlock: 201, toBlock: 300, createdTs: 1 });
    const s = await repos.ingestGaps.summary(200);
    expect(s.drainableBlocks).toBe(101);
    expect(s.blockedBlocks).toBe(100);
    // A range starting exactly at the head contributes one drainable block.
    const t = await repos.ingestGaps.summary(201);
    expect(t.drainableBlocks).toBe(102);
    expect(t.blockedBlocks).toBe(99);
  });

  it("without a bound counts every pending block as drainable", async () => {
    const repos = await seed();
    const s = await repos.ingestGaps.summary();
    expect(s.drainableBlocks).toBe(s.pendingBlocks);
    expect(s.blockedBlocks).toBe(0);
  });

  it("never counts parked blocks as drainable or blocked", async () => {
    const { repos } = makeEnv();
    await repos.ingestGaps.record({ fromBlock: 100, toBlock: 199, createdTs: 1 });
    await repos.ingestGaps.park(100, 199);
    expect(await repos.ingestGaps.summary(150)).toEqual({
      pending: 0,
      parked: 1,
      pendingBlocks: 0,
      parkedBlocks: 100,
      oldestPendingFrom: null,
      newestPendingTo: null,
      drainableBlocks: 0,
      blockedBlocks: 0,
    });
  });

  it("reports an empty ledger as zeros and nulls", async () => {
    const { repos } = makeEnv();
    expect(await repos.ingestGaps.summary(1_000)).toEqual({
      pending: 0,
      parked: 0,
      pendingBlocks: 0,
      parkedBlocks: 0,
      oldestPendingFrom: null,
      newestPendingTo: null,
      drainableBlocks: 0,
      blockedBlocks: 0,
    });
  });
});

describe("launches.listByBlockRange (SQLite)", () => {
  const launch = (token: string, block: number, ts: number) => ({
    token,
    deployer: "0xdeployer00000000000000000000000000000001",
    pool: "0xpool000000000000000000000000000000000000",
    pairToken: "0xweth000000000000000000000000000000000000",
    factory: "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd",
    block,
    ts,
    txHash: `0xtx${token.slice(2, 8)}`,
    initialBuyAmount: "0",
  });

  it("returns inclusive bounds in chain order — the alerts launch-stream window read", async () => {
    const { repos } = makeEnv();
    await repos.launches.upsert(launch("0xaaa0000000000000000000000000000000000001", 150, 3));
    await repos.launches.upsert(launch("0xaaa0000000000000000000000000000000000002", 100, 1));
    await repos.launches.upsert(launch("0xaaa0000000000000000000000000000000000003", 120, 2));
    await repos.launches.upsert(launch("0xaaa0000000000000000000000000000000000004", 151, 4));

    const window = await repos.launches.listByBlockRange(100, 150);
    expect(window.map((l) => l.block)).toEqual([100, 120, 150]);
    // Both bounds inclusive; rows outside stay outside.
    expect(await repos.launches.listByBlockRange(151, 151)).toHaveLength(1);
    expect(await repos.launches.listByBlockRange(152, 500)).toEqual([]);
  });
});

describe("launches.listImageScanQueue (SQLite)", () => {
  it("leaves out launches whose creation tx hash is not known yet", async () => {
    const { repos } = makeEnv();
    const tok = (address: string) => ({
      address, symbol: "T", name: "T", decimals: 18, totalSupply: "0", firstSeenBlock: 1, logoUrl: null,
    });
    const launch = (token: string, block: number, txHash: string) => ({
      token, deployer: "0xdeployer00000000000000000000000000000001", pool: "0xpool000000000000000000000000000000000000",
      pairToken: "0xweth000000000000000000000000000000000000", factory: "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd",
      block, ts: block, txHash, initialBuyAmount: "0",
    });
    const known = "0x00000000000000000000000000000000000000a1";
    const unknown = "0x00000000000000000000000000000000000000a2";
    await repos.tokens.upsert(tok(known));
    await repos.tokens.upsert(tok(unknown));
    await repos.launches.upsert(launch(known, 10, `0x${"ab".repeat(32)}`));
    await repos.launches.upsert(launch(unknown, 11, ""));

    const queue = await repos.launches.listImageScanQueue(10);
    // The newer launch has no hash, so a node could only refuse the read.
    expect(queue.map((l) => l.token)).toEqual([known]);
  });
});

describe("tokenListings.rebuild (SQLite)", () => {
  it("forwards through the adapter and registers the UDFs on a fresh :memory: handle", async () => {
    // Smoke for the SQL-side rebuild twin: a two-pair market (one clears the
    // floor, one is dust) folds into exactly one listing row, and the row
    // reads back through getMany. Proves adapter forwarding + the three
    // nest_* functions the statement needs (raw→number, JS upper, seq sum).
    const { repos } = makeEnv();
    const W = "0x000000000000000000000000000000000000beef";
    const A = "0x00000000000000000000000000000000000000aa";
    const B = "0x00000000000000000000000000000000000000bb";
    const tok = (address: string, symbol: string) => ({
      address, symbol, name: symbol, decimals: 18, totalSupply: "0", firstSeenBlock: 1, logoUrl: null,
    });
    await repos.tokens.upsert(tok(W, "WETH"));
    await repos.tokens.upsert(tok(A, "AAA"));
    await repos.tokens.upsert(tok(B, "BBB"));
    const pr = (address: string, base: string, wethReserve: string, lastTs: number) => ({
      address, token0: base, token1: W, factory: "0xfac", createdBlock: 1,
      reserve0: "1", reserve1: wethReserve, version: "v2" as const, sqrtPriceX96: null,
      feeTier: 3000, lastBlock: 1, lastTs,
    });
    await repos.pairs.upsert(pr("0x0000000000000000000000000000000000000a0a", A, "1000000000000000000", 100));
    await repos.pairs.upsert(pr("0x0000000000000000000000000000000000000b0b", B, "1000", 200)); // dust

    const result = await repos.tokenListings.rebuild({
      wrappedNative: W,
      listedQuotes: [W],
      excludeStableBases: true,
      stableAddresses: [],
      stableSymbols: ["USDC"],
      ethUsd: 2000,
      minLiquidityUsd: 50,
      wethDecimals: 18,
      now: 1_700_000_000,
    });
    expect(result).toEqual({ rows: 1, hadCandidates: true, changed: 1, deleted: 0 });

    const row = (await repos.tokenListings.getMany([A])).get(A);
    expect(row).toEqual({
      address: A,
      primaryPool: "0x0000000000000000000000000000000000000a0a",
      volume24hUsd: 0,
      volume24hNative: 0,
      txns24h: 0,
      priceChange24h: null,
      liquidityUsd: 4000,
      liquidityNative: 2, // 2 × 1 WETH; × the recorded 2000 = the $4000 above
      pairCount: 1,
      lastTs: 100,
      updatedAt: 1_700_000_000,
    });
    expect((await repos.tokenListings.getMany([B])).size).toBe(0);
    // computeRows is the SELECT-only twin: same rows, nothing written.
    const before = await repos.tokenListings.count();
    const computed = await repos.tokenListings.computeRows({
      wrappedNative: W, listedQuotes: [W], excludeStableBases: true, stableAddresses: [],
      stableSymbols: ["USDC"], ethUsd: 2000, minLiquidityUsd: 50, wethDecimals: 18, now: 1_700_000_000,
    });
    expect(computed).toEqual([row]);
    expect(await repos.tokenListings.count()).toBe(before);
  });
});
