import { afterEach, describe, expect, it, beforeEach, vi } from "vitest";

import type { RpcBlock, RpcReceipt, StoredBlock, StoredTransaction } from "../types";
import { fakeClient, makeEnv, topic, uint } from "../test/kit";
import { CoreIndexer, META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { RelationshipAggregator } from "../indexers/core/RelationshipAggregator";
import { TRANSFER_TOPIC } from "../indexers/core/decode";
import { ExplorerService, parseTransactionCursor } from "./ExplorerService";
import { LabelService } from "./LabelService";

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";

function block(): { block: RpcBlock; receipts: Record<string, RpcReceipt> } {
  const b: RpcBlock = {
    number: 50,
    hash: "0xblockhash",
    parentHash: "0xparent",
    timestamp: 1_700_000_000,
    miner: WALLET_B,
    gasUsed: 21000n,
    gasLimit: 30_000_000n,
    baseFeePerGas: 7n,
    transactions: [
      {
        hash: "0xtxa",
        from: WALLET_A,
        to: TOKEN,
        value: 5n,
        nonce: 1,
        gasLimit: 60000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0xa9059cbb",
        index: 0,
      },
    ],
  };
  const receipts: Record<string, RpcReceipt> = {
    "0xtxa": {
      hash: "0xtxa",
      status: 1,
      gasUsed: 51000n,
      effectiveGasPrice: 10n,
      contractAddress: null,
      logs: [
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(WALLET_A), topic(WALLET_B)],
          data: uint(500n),
          index: 0,
        },
      ],
    },
  };
  return { block: b, receipts };
}

async function setup(prices?: import("../pricing").PriceService) {
  const env = makeEnv();
  const { block: b, receipts } = block();
  const client = fakeClient({ head: 60, blocks: { 50: b }, receipts, balances: { [WALLET_A]: 42n } });
  const indexer = new CoreIndexer(
    client,
    env.explorer,
    env.repos.tokens,
    { chainId: 4663, confirmations: 2, pollIntervalMs: 1000, maxBlocksPerTick: 4, backfillBlocks: 10, historyBackfillBlocks: 0, receiptConcurrency: 2, blockConcurrency: 2, maxLagBlocks: 0, resolveBytecode: false },
    env.logger,
  );
  await indexer.ingestBlock(50);
  await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 50);

  const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
  await agg.runOnce();

  // Seed a token metadata row so classification returns TOKEN.
  await env.repos.tokens.upsert({ address: TOKEN, symbol: "TKN", name: "Test Token", decimals: 18, totalSupply: "1000", firstSeenBlock: 50 });
  // List TOKEN with a primary pool: wallet-balance pricing goes through the
  // screener's trust boundary (primary-pool spot), so an unlisted token is
  // deliberately unpriced no matter what the price service could say.
  const POOL = "0x9999000000000000000000000000000000009999";
  await env.repos.pairs.upsert({
    address: POOL, token0: TOKEN, token1: "0x000000000000000000000000000000000000beef",
    factory: "0xfac", createdBlock: 1, reserve0: "0", reserve1: "0", version: "v2",
    sqrtPriceX96: null, feeTier: 3000, lastBlock: 1, lastTs: 1_700_000_000,
  });
  await env.repos.tokenListings.replaceAll([{
    address: TOKEN, primaryPool: POOL, volume24hUsd: 0, volume24hNative: 0, txns24h: 0,
    priceChange24h: null, liquidityUsd: 1_000, liquidityNative: null, pairCount: 1, lastTs: 0, updatedAt: 0,
  }]);

  const labels = new LabelService(env.explorer, env.repos.tokens, env.repos.pairs, env.repos.launches, 4663);
  const service = new ExplorerService(
    env.explorer,
    env.repos.tokens,
    env.repos.pairs,
    env.repos.launches,
    labels,
    client,
    { chainId: 4663, nativeSymbol: "ETH", maxGraphNodes: 50, flags: { explorer: true } },
    env.logger,
    prices,
    env.repos.tokenListings,
  );
  return { env, service };
}

describe("ExplorerService", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    ctx = await setup();
  });

  it("reports honest indexer health/lag", async () => {
    const health = await ctx.service.health();
    expect(health.chainHead).toBe(60);
    expect(health.indexedBlock).toBe(50);
    expect(health.lag).toBe(10);
    expect(health.blockCount).toBe(1);
  });

  it("reads a transaction's logs and transfers at the transaction's own block (Plan A PR-2 byTx hint)", async () => {
    const hints: Array<[string, string, number]> = [];
    const spy = <T>(name: string, repo: { byTx(hash: string, block: number): Promise<T> }) => {
      const real = repo.byTx.bind(repo);
      repo.byTx = (hash: string, block: number) => {
        hints.push([name, hash, block]);
        return real(hash, block);
      };
    };
    spy("logs", ctx.env.explorer.logs);
    spy("tokenTransfers", ctx.env.explorer.tokenTransfers);
    spy("nativeTransfers", ctx.env.explorer.nativeTransfers);
    const page = await ctx.service.getTransaction("0xtxa");
    expect(page?.tokenTransfers).toHaveLength(1);
    expect(hints).toEqual([
      ["logs", "0xtxa", 50],
      ["tokenTransfers", "0xtxa", 50],
      ["nativeTransfers", "0xtxa", 50],
    ]);
  });

  describe("health cache (the status endpoint every page polls)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** Steps every Date.now() reader forward while real time keeps flowing. */
    function shiftClock() {
      const realNow = Date.now;
      let offset = 0;
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
      return (ms: number) => {
        offset += ms;
      };
    }

    it("serves a second call inside the TTL without recomputing, and recomputes after it", async () => {
      const advance = shiftClock();
      const counts = vi.spyOn(ctx.env.explorer.blocks, "count");
      const first = await ctx.service.health();
      advance(4_000);
      expect(await ctx.service.health()).toEqual(first);
      expect(counts).toHaveBeenCalledTimes(1);
      advance(1_000);
      await ctx.service.health();
      expect(counts).toHaveBeenCalledTimes(2);
    });

    it("collapses concurrent cold calls into one build", async () => {
      const counts = vi.spyOn(ctx.env.explorer.blocks, "count");
      const results = await Promise.all([ctx.service.health(), ctx.service.health(), ctx.service.health()]);
      expect(new Set(results).size).toBe(1);
      expect(counts).toHaveBeenCalledTimes(1);
    });

    it("does not cache an error", async () => {
      const counts = vi
        .spyOn(ctx.env.explorer.transactions, "count")
        .mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));
      await expect(ctx.service.health()).rejects.toThrow("statement timeout");
      expect((await ctx.service.health()).transactionCount).toBe(1);
      expect(counts).toHaveBeenCalledTimes(2);
    });

    it("leaves the overview reading live health", async () => {
      expect((await ctx.service.health()).indexedBlock).toBe(50);
      await ctx.env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 55);
      expect((await ctx.service.health()).indexedBlock).toBe(50); // cached
      expect((await ctx.service.overview()).indexer.indexedBlock).toBe(55);
    });
  });

  it("classifies search input by shape", async () => {
    expect(await ctx.service.search("0xtxa" + "0".repeat(60), 10)).toBeDefined();
    const addr = (await ctx.service.search(WALLET_A, 10)).results[0] as { type: string; address: string };
    expect(addr.address).toBe(WALLET_A);
    const tokenResult = (await ctx.service.search(TOKEN, 10)).results[0] as { type: string; entityType: string };
    expect(tokenResult.entityType).toBe("TOKEN");
  });

  it("returns an address graph traceable to indexed relationships", async () => {
    const graph = await ctx.service.addressGraph(WALLET_A, { direction: "all", maxNodes: 50, minInteractions: 0 });
    expect(graph.rootNode.address).toBe(WALLET_A);
    expect(graph.nodes.length).toBeGreaterThanOrEqual(2);
    expect(graph.edges.length).toBeGreaterThanOrEqual(1);
    for (const e of graph.edges) {
      expect(e.strength).toBeGreaterThanOrEqual(0);
      expect(e.strength).toBeLessThanOrEqual(1);
    }
  });

  it("aggregates counterparties without scanning full history", async () => {
    const cps = await ctx.service.addressCounterparties(WALLET_A, 25);
    expect(cps.total).toBeGreaterThanOrEqual(1);
    const token = cps.items.find((c) => c.address === TOKEN);
    expect(token).toBeDefined();
  });

  it("serves token metadata + derived holders", async () => {
    const token = await ctx.service.getToken(TOKEN);
    expect(token?.symbol).toBe("TKN");
    const holders = await ctx.service.tokenHolders(TOKEN, 10);
    expect(holders.holders.find((h) => h.address === WALLET_B)?.balance).toBe("500");
  });

  it("derives overview 24h totals from the range aggregate and caches it", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // Two blocks inside the trailing 24h; the ingested block 50 (2023 ts) is far
    // outside it — under the old latest-200 filter these were indistinguishable.
    await ctx.env.explorer.blocks.upsertMany([
      freshBlock(51, "0xb51", nowSec - 120, 5, 2),
      freshBlock(52, "0xb52", nowSec - 60, 7, 3),
    ]);
    const spy = vi.spyOn(ctx.env.explorer.blocks, "countsSince");

    const first = await ctx.service.overview();
    expect(first.network.transactions24h).toBe(12);
    expect(first.network.tokenTransfers24h).toBe(5);

    // Second call inside the TTL serves the cached sums — no second aggregate.
    const second = await ctx.service.overview();
    expect(second.network.transactions24h).toBe(12);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("reports unknown (null) 24h totals when the window has no blocks", async () => {
    // Only block 50 exists and its ts is years outside the window.
    const out = await ctx.service.overview();
    expect(out.network.transactions24h).toBeNull();
    expect(out.network.tokenTransfers24h).toBeNull();
  });

  it("survives a failing 24h aggregate instead of 500ing the overview", async () => {
    // Regression: the first cold run of countsSince under catch-up I/O exceeded
    // the api-role statement timeout and took the whole overview page down.
    // A nicety stat must degrade to unknown, never sink the endpoint.
    const spy = vi
      .spyOn(ctx.env.explorer.blocks, "countsSince")
      .mockRejectedValueOnce(new Error("canceling statement due to statement timeout"));

    const out = await ctx.service.overview();
    expect(out.network.transactions24h).toBeNull();
    expect(out.network.latestBlock).not.toBeNull(); // rest of the page intact

    // The failure is cached with a retry backoff — the next call inside that
    // window must not re-run the struggling aggregate.
    await ctx.service.overview();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("derives getAddress transactionCount from address_stats, not COUNT(*)", async () => {
    const countSpy = vi.spyOn(ctx.env.explorer.transactions, "countForAddress");
    const stat = await ctx.env.explorer.addresses.get(WALLET_A);
    expect(stat).toBeDefined();

    const out = await ctx.service.getAddress(WALLET_A);
    // Documented display-count semantic: sent + recv (a self-transfer would
    // count twice here where an OR-count counted it once).
    expect(out.transactionCount).toBe(stat!.sentCount + stat!.recvCount);
    expect(countSpy).not.toHaveBeenCalled();
  });

  it("a missing stats row answers zero WITHOUT the exact-count scan", async () => {
    // The old fallback COUNT walked the whole transactions table for every
    // never-seen address (the from/to indexes were dropped 2026-08-15) and
    // 500'd the page on the statement timeout. A missing stats row IS the
    // answer: the indexer has never seen the address.
    const unknown = "0x9999999999999999999999999999999999999999";
    const countSpy = vi.spyOn(ctx.env.explorer.transactions, "countForAddress");

    const out = await ctx.service.getAddress(unknown);
    expect(countSpy).not.toHaveBeenCalled();
    expect(out.transactionCount).toBe(0);
  });

  it("caches the counterparty count across getAddress and addressCounterparties", async () => {
    const spy = vi.spyOn(ctx.env.explorer.relationships, "countCounterparties");
    await ctx.service.getAddress(WALLET_A);
    await ctx.service.addressCounterparties(WALLET_A, 10);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("caches the token text-search per normalized (query, limit) within the TTL", async () => {
    const spy = vi.spyOn(ctx.env.repos.tokens, "search");
    const first = await ctx.service.search("Test", 10);
    expect(first.results.some((r) => (r as { type: string }).type === "token")).toBe(true);

    // Uncached, every keystroke of the search box paid a ~340ms ILIKE seq
    // scan over the ~240k-row tokens table; a repeat of the same query within
    // the TTL must never reach the repository.
    await ctx.service.search("Test", 10);
    await ctx.service.search("TEST", 10); // key is case-normalized
    expect(spy).toHaveBeenCalledTimes(1);

    // A different query or limit is its own entry and does hit the repo.
    await ctx.service.search("Test", 5);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("prices the native balance in USD on getAddress (awaited, additive)", async () => {
    // Async fake proves the value is awaited, not a Promise that would
    // JSON-serialize as {} — the same regression class addressTokens had.
    const prices = {
      getNativeUsd: async () => 2500,
    } as unknown as import("../pricing").PriceService;
    const { service } = await setup(prices);

    const out = await service.getAddress(WALLET_A);
    expect(out.nativeBalance).toBe("42"); // wei, from the fake client
    expect(out.nativeUsd).toBeCloseTo((42 / 1e18) * 2500, 15);
  });

  it("degrades nativeUsd to null instead of failing getAddress", async () => {
    // Throwing price source: balance survives, USD is unknown.
    const throwing = {
      getNativeUsd: async () => {
        throw new Error("rpc down");
      },
    } as unknown as import("../pricing").PriceService;
    const { service } = await setup(throwing);
    const out = await service.getAddress(WALLET_A);
    expect(out.nativeUsd).toBeNull();
    expect(out.nativeBalance).toBe("42");

    // Unpriced chain (no WETH/stable pool yet): null, not $0.
    const unpriced = {
      getNativeUsd: async () => null,
    } as unknown as import("../pricing").PriceService;
    const { service: s2 } = await setup(unpriced);
    expect((await s2.getAddress(WALLET_A)).nativeUsd).toBeNull();

    // No price service wired at all (ctx default): field present, null.
    expect((await ctx.service.getAddress(WALLET_A)).nativeUsd).toBeNull();
  });

  it("joins wallet holdings with token metadata and an awaited USD price", async () => {
    // A fake async price source proves the value is awaited: the old code
    // assigned the bare Promise, which JSON-serializes as {} and broke the UI.
    // Priced via the PRIMARY-POOL spot (the mark-price law) — the recursive
    // walk once valued a wallet token at $492 against a $0.005 token page.
    const prices = {
      spotPriceUsdFromPair: async (_pair: unknown, t: string) => (t === TOKEN ? 0.25 : null),
    } as unknown as import("../pricing").PriceService;
    const { service } = await setup(prices);

    const out = await service.addressTokens(WALLET_B, 50);
    expect(out.total).toBe(1);
    const holding = out.tokens[0];
    expect(holding.tokenAddress).toBe(TOKEN);
    expect(holding.balance).toBe("500");
    expect(holding.symbol).toBe("TKN");
    expect(holding.name).toBe("Test Token");
    expect(holding.decimals).toBe(18);
    expect(holding.priceUsd).toBe(0.25);
  });

  it("degrades holdings priceUsd to null when the price source throws", async () => {
    const prices = {
      spotPriceUsdFromPair: async () => {
        throw new Error("rpc down");
      },
    } as unknown as import("../pricing").PriceService;
    const { service } = await setup(prices);

    const out = await service.addressTokens(WALLET_B, 50);
    expect(out.tokens[0].priceUsd).toBeNull();
    expect(out.tokens[0].balance).toBe("500");
  });

  it("falls back to contract_creations for token creation provenance", async () => {
    // No launch row exists for TOKEN in this fixture — only a creation record.
    await ctx.env.explorer.contractCreations.upsert({
      address: TOKEN,
      creator: WALLET_A,
      txHash: "0xcreate",
      blockNumber: 49,
      ts: 1_699_999_000,
      bytecodeHash: null,
      isProxy: 0,
      implementation: null,
    });

    const token = await ctx.service.getToken(TOKEN);
    expect(token?.deployer).toBe(WALLET_A);
    expect(token?.deploymentTx).toBe("0xcreate");
    expect(token?.creationBlock).toBe(49);
    expect(token?.creationTs).toBe(1_699_999_000);
  });

  it("emits and follows composite transaction cursors without dropping the rest of a block", async () => {
    await ctx.env.explorer.transactions.upsertMany([
      ...Array.from({ length: 4 }, (_, txIndex) => selfTx({ hash: `0xnew${txIndex}`, blockNumber: 60, txIndex,
        to: txIndex === 1 ? WALLET_A : WALLET_B })), selfTx({ hash: "0xolder", blockNumber: 59 }),
    ]);
    for (const read of [
      (cursor?: string) => ctx.service.listTransactions(2, cursor),
      (cursor?: string) => ctx.service.addressTransactions(WALLET_A, "all", 2, cursor),
    ]) {
      const first = await read();
      expect(first.cursor).toBe(60);
      expect(first.nextCursor).toBe("60:2");
      const hashes: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await read(cursor);
        hashes.push(...page.items.map(t => t.hash));
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      expect(hashes).toEqual(["0xnew3", "0xnew2", "0xnew1", "0xnew0", "0xolder", "0xtxa"]);
    }
    expect((await ctx.service.listTransactions(2, 60)).items.map(t => t.hash)).toEqual(["0xolder", "0xtxa"]);
    expect(parseTransactionCursor("60:0")).toEqual({ block: 60, txIndex: 0 });
    expect(parseTransactionCursor(0.5)).toBeUndefined();
  });

  it("emits and follows composite address-transfer cursors", async () => {
    await ctx.env.explorer.tokenTransfers.insertMany(Array.from({ length: 4 }, (_, logIndex) => ({
      chainId: 4663, txHash: `0xnewtransfer${logIndex}`, logIndex, blockNumber: 60, ts: 1_700_000_000,
      token: TOKEN, from: WALLET_A, to: logIndex === 1 ? WALLET_A : WALLET_B, amount: "1", decimals: 18,
      symbol: "TKN", name: "Test Token", isMint: 0, isBurn: 0,
    })));
    const first = await ctx.service.addressTransfers(WALLET_A, 2);
    expect(first.cursor).toBe(60);
    expect(first.nextCursor).toBe("60:2");
    const second = await ctx.service.addressTransfers(WALLET_A, 2, first.nextCursor);
    expect(second.items.map(t => t.logIndex)).toEqual([1, 0]);
    expect(second.nextCursor).toBe("60:0");
    const third = await ctx.service.addressTransfers(WALLET_A, 2, second.nextCursor);
    expect(third.items.map(t => t.txHash)).toEqual(["0xtxa"]);
    expect(third.nextCursor).toBeUndefined();
    expect((await ctx.service.addressTransfers(WALLET_A, 2, 60)).items.map(t => t.txHash)).toEqual(["0xtxa"]);
  });

  it("returns a self-transfer exactly once from addressTransactions('all')", async () => {
    const self = "0x7777777777777777777777777777777777777777";
    await ctx.env.explorer.transactions.upsertMany([
      selfTx({ hash: "0xselftx", from: self, to: self, blockNumber: 51 }),
    ]);
    // Production invariant: any address with rows has been touched into
    // address_stats by the aggregator — the cold-address gate relies on it.
    await ctx.env.explorer.addresses.touchMany([{ address: self, ts: 1_000, block: 51, sent: 1, recv: 1 }]);

    const { items } = await ctx.service.addressTransactions(self, "all", 10);
    expect(items).toHaveLength(1);
    expect(items[0].hash).toBe("0xselftx");
  });
});

function freshBlock(number: number, hash: string, ts: number, txCount: number, tokenTransferCount: number): StoredBlock {
  return {
    number,
    hash,
    parentHash: null,
    ts,
    miner: null,
    gasUsed: "0",
    gasLimit: "0",
    baseFee: null,
    txCount,
    nativeValue: "0",
    tokenTransferCount,
    contractDeployments: 0,
    failedTxCount: 0,
    indexedAt: ts,
  };
}

function selfTx(over: Partial<StoredTransaction>): StoredTransaction {
  return {
    hash: "0xtx",
    blockNumber: 1,
    blockHash: null,
    ts: 1000,
    txIndex: 0,
    from: WALLET_A,
    to: WALLET_B,
    createdContract: null,
    nonce: null,
    value: "0",
    gas: null,
    gasPrice: null,
    maxFee: null,
    maxPriorityFee: null,
    txType: null,
    input: "0x",
    methodSelector: null,
    methodName: null,
    status: 1,
    gasUsed: null,
    effectiveGasPrice: null,
    fee: null,
    logCount: 0,
    tokenTransferCount: 0,
    category: null,
    error: null,
    ...over,
  };
}

describe("never-seen addresses (§cold-address honesty)", () => {
  const UNSEEN = "0x00000000000000000000000000000000000dead0";

  it("getAddress answers zeros from the stats probe — the fallback scan is gone", async () => {
    const { env, service } = await setup();
    // If anything touches the exact-count scan for a cold address, fail loud:
    // that path full-scanned the 100M-row table in production and 500'd the page.
    env.explorer.transactions.countForAddress = async () => {
      throw new Error("cold address must not reach the transactions scan");
    };
    const detail = await service.getAddress(UNSEEN);
    expect(detail.transactionCount).toBe(0);
    expect(detail.firstSeenTs).toBeNull();
    expect(detail.entityType).toBe("WALLET");
  });

  it("per-address lists short-circuit to empty without touching the big tables", async () => {
    const { env, service } = await setup();
    env.explorer.transactions.byAddress = async () => {
      throw new Error("cold address must not walk transactions");
    };
    env.explorer.tokenTransfers.byAddress = async () => {
      throw new Error("cold address must not walk token_transfers");
    };
    expect(await service.addressTransactions(UNSEEN, "all", 30)).toEqual({ items: [], cursor: undefined });
    expect(await service.addressTransfers(UNSEEN, 30)).toEqual({ items: [], cursor: undefined });
  });

  it("a SEEN address still reads its lists — the gate only stops cold walks", async () => {
    const { service } = await setup();
    const txs = await service.addressTransactions(WALLET_A, "all", 30);
    expect(txs.items.length).toBeGreaterThan(0);
  });
});
