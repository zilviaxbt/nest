import { describe, expect, it, vi } from "vitest";

import type { Log, RpcBlock, RpcReceipt, Token } from "../../types";
import { fakeClient, makeEnv, topic, uint } from "../../test/kit";
import {
  contiguousRuns,
  CoreIndexer,
  META_EXPLORER_BACKFILL_FLOOR,
  META_EXPLORER_INGEST_BLOCKS,
  META_EXPLORER_LAST_BLOCK,
  type ExplorerIngestCounter,
  type CoreIndexerConfig,
} from "./CoreIndexer";
import { MAX_PASS_BLOCKS, META_REL_BLOCK, RelationshipAggregator } from "./RelationshipAggregator";
import { TRANSFER_TOPIC, ZERO_ADDRESS } from "./decode";

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const NEW_CONTRACT = "0x4444444444444444444444444444444444444444";

function buildBlock(): { block: RpcBlock; receipts: Record<string, RpcReceipt> } {
  const block: RpcBlock = {
    number: 100,
    hash: "0xabc",
    parentHash: "0xdef",
    timestamp: 1_700_000_000,
    miner: "0x9999999999999999999999999999999999999999",
    gasUsed: 21000n,
    gasLimit: 30_000_000n,
    baseFeePerGas: 7n,
    transactions: [
      // 1) ERC-20 transfer + native value, A -> B
      {
        hash: "0xtx1",
        from: WALLET_A,
        to: TOKEN,
        value: 1_000_000_000_000_000_000n,
        nonce: 1,
        gasLimit: 60000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0xa9059cbb", // transfer selector
        index: 0,
      },
      // 2) contract creation
      {
        hash: "0xtx2",
        from: WALLET_B,
        to: null,
        value: 0n,
        nonce: 2,
        gasLimit: 500000n,
        gasPrice: 10n,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
        type: 0,
        data: "0x6080",
        index: 1,
      },
    ],
  };

  const receipts: Record<string, RpcReceipt> = {
    "0xtx1": {
      hash: "0xtx1",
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
        // mint: from zero
        {
          address: TOKEN,
          topics: [TRANSFER_TOPIC, topic(ZERO_ADDRESS), topic(WALLET_A)],
          data: uint(1000n),
          index: 1,
        },
      ],
    },
    "0xtx2": {
      hash: "0xtx2",
      status: 1,
      gasUsed: 400000n,
      effectiveGasPrice: 10n,
      contractAddress: NEW_CONTRACT,
      logs: [],
    },
  };

  return { block, receipts };
}

function makeIndexer(overrides: Partial<CoreIndexerConfig> = {}) {
  const env = makeEnv();
  const { block, receipts } = buildBlock();
  const client = fakeClient({ head: 105, blocks: { 100: block }, receipts });
  const indexer = new CoreIndexer(
    client,
    env.explorer,
    env.repos.tokens,
    {
      chainId: 4663,
      confirmations: 2,
      pollIntervalMs: 1000,
      maxBlocksPerTick: 4,
      backfillBlocks: 10,
      historyBackfillBlocks: 0,
      receiptConcurrency: 2,
      blockConcurrency: 2,
      maxLagBlocks: 0,
      resolveBytecode: false,
      ...overrides,
    },
    env.logger,
  );
  return { env, indexer, client, block, receipts };
}

describe("CoreIndexer.decodeBlock", () => {
  it("decodes ERC-20 transfers, native transfers and contract creations", async () => {
    const { indexer, block, receipts } = makeIndexer();
    const map = new Map(Object.entries(receipts).map(([k, v]) => [k, v]));
    const decoded = await indexer.decodeBlock(block, map);

    expect(decoded.block.number).toBe(100);
    expect(decoded.block.txCount).toBe(2);
    expect(decoded.transactions).toHaveLength(2);
    expect(decoded.tokenTransfers).toHaveLength(2);
    expect(decoded.nativeTransfers).toHaveLength(1);
    expect(decoded.contractCreations).toHaveLength(1);

    // Method name resolved from real selector.
    expect(decoded.transactions[0].methodName).toBe("transfer");
    // Mint flagged.
    const mint = decoded.tokenTransfers.find((t) => t.from === ZERO_ADDRESS);
    expect(mint?.isMint).toBe(1);
    // Contract creation captured with creator.
    expect(decoded.contractCreations[0].address).toBe(NEW_CONTRACT);
    expect(decoded.contractCreations[0].creator).toBe(WALLET_B);
    // Raw logs always retained.
    expect(decoded.logs).toHaveLength(2);
    // Block aggregate token transfer count.
    expect(decoded.block.tokenTransferCount).toBe(2);
    expect(decoded.block.contractDeployments).toBe(1);
  });
});

describe("CoreIndexer.ingestBlock", () => {
  it("persists and is idempotent when re-ingesting", async () => {
    const { env, indexer } = makeIndexer();
    // Novelty is reported once: the first ingest inserts the blocks row, the
    // re-run only refreshes rows.
    expect(await indexer.ingestBlock(100)).toBe(true);
    expect(await indexer.ingestBlock(100)).toBe(false); // re-run must not duplicate

    expect(await env.explorer.blocks.count()).toBe(1);
    expect(await env.explorer.transactions.count()).toBe(2);
    expect(await env.explorer.tokenTransfers.byTx("0xtx1", 100)).toHaveLength(2);
    expect((await env.explorer.contractCreations.get(NEW_CONTRACT))?.creator).toBe(WALLET_B);

    const holders = await env.explorer.tokenTransfers.topHolders(TOKEN, 10);
    // WALLET_A minted 1000, sent 500 -> 500; WALLET_B received 500.
    const a = holders.find((h) => h.address === WALLET_A);
    const b = holders.find((h) => h.address === WALLET_B);
    expect(a?.balance).toBe("500");
    expect(b?.balance).toBe("500");

    // Additive address_stats counters are gated on blocks-row freshness: the
    // re-ingest above must leave every counter exactly where one ingest put it
    // (block 100 has tx1 A->TOKEN and creation tx2 from B).
    const statA = await env.explorer.addresses.get(WALLET_A);
    expect(statA?.sentCount).toBe(1);
    expect(statA?.recvCount).toBe(0);
    const statB = await env.explorer.addresses.get(WALLET_B);
    expect(statB?.sentCount).toBe(1);
    expect(statB?.createdContracts).toBe(1);
    expect((await env.explorer.addresses.get(TOKEN))?.recvCount).toBe(1);
  });
});

describe("CoreIndexer history-window commit (freshness gate + floor-in-transaction)", () => {
  it("rides the floor on the commit and reports novelty exactly once across a replay", async () => {
    const { env, indexer } = makeIndexer();
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const w1 = await seam.prepareWindow(100, 100, { advanceLiveWatermark: false });
    const r1 = await seam.commitWindow(w1, { backfillFloor: 100 });
    expect(r1.novel).toEqual([100]);
    // The floor landed with the rows — no follow-up write to crash between.
    expect(await env.explorer.meta.getNumber(META_EXPLORER_BACKFILL_FLOOR)).toBe(100);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(1);

    // Crash replay of the same chunk: data dedupes, nothing reports novel, and
    // the additive counters hold.
    const w2 = await seam.prepareWindow(100, 100, { advanceLiveWatermark: false });
    const r2 = await seam.commitWindow(w2, { backfillFloor: 100 });
    expect(r2.novel).toEqual([]);
    expect((await env.explorer.addresses.get(WALLET_A))?.sentCount).toBe(1);
    expect((await env.explorer.addresses.get(WALLET_B))?.sentCount).toBe(1);
  });
});

describe("contiguousRuns", () => {
  it("splits ascending numbers into inclusive consecutive runs", () => {
    expect(contiguousRuns([])).toEqual([]);
    expect(contiguousRuns([5])).toEqual([[5, 5]]);
    expect(contiguousRuns([1, 2, 3, 7, 9, 10])).toEqual([
      [1, 3],
      [7, 7],
      [9, 10],
    ]);
    // Duplicates collapse instead of opening a bogus run.
    expect(contiguousRuns([4, 4, 5])).toEqual([[4, 5]]);
  });
});

describe("CoreIndexer receipts source", () => {
  it("uses eth_getBlockReceipts when available (no per-tx fallback)", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    const list = Object.values(receipts);
    const base = fakeClient({ head: 105, blocks: { 100: block } });
    // Per-tx path returns nothing; only the block-receipts path can populate data.
    const client = {
      ...base,
      getTransactionReceipt: async () => null,
      getBlockReceipts: async (n: number) => (n === 100 ? list : null),
    };
    const indexer = new CoreIndexer(
      client,
      env.explorer,
      env.repos.tokens,
      {
        chainId: 4663,
        confirmations: 2,
        pollIntervalMs: 1000,
        maxBlocksPerTick: 4,
        backfillBlocks: 10,
        historyBackfillBlocks: 0,
        receiptConcurrency: 2,
        blockConcurrency: 2,
        maxLagBlocks: 0,
        resolveBytecode: false,
      },
      env.logger,
    );

    await indexer.ingestBlock(100);

    expect(await env.explorer.transactions.count()).toBe(2);
    // Transfers only exist if receipt logs were read via eth_getBlockReceipts.
    expect(await env.explorer.tokenTransfers.byTx("0xtx1", 100)).toHaveLength(2);
    expect((await env.explorer.contractCreations.get(NEW_CONTRACT))?.creator).toBe(WALLET_B);
  });
});

/** Private-method seam: the live/history loops drive prepareWindow → commitWindow. */
interface WindowSeam {
  running: boolean;
  prepareWindow(
    from: number,
    to: number,
    opts: { advanceLiveWatermark: boolean },
  ): Promise<unknown>;
  commitWindow(
    prepared: unknown,
    opts?: { backfillFloor?: number },
  ): Promise<{ from: number; to: number; count: number; novel: number[]; preRelWatermark: number }>;
}

/** Private-method seam: the one-shot history walk, driven with its sleeps stubbed. */
interface HistorySeam {
  running: boolean;
  historySleep(ms: number): Promise<void>;
  historyBackfillLoop(): Promise<void>;
}

/**
 * Postgres for the coverage-lock tests. Each explorer transaction holds its
 * own pool connection there, so only the in-process coverage lock
 * (relationshipCoverage.ts) orders a sweep pass against a source commit. The
 * SQLite rollback store runs one explorer transaction at a time per
 * connection (the adapter's TxGate), which orders them with or without the
 * lock and so hides its removal; a pass-through transaction() takes that
 * gate away.
 */
function modelPostgresTransactions(env: ReturnType<typeof makeEnv>): void {
  vi.spyOn(env.explorer, "transaction").mockImplementation((fn) => fn(env.explorer));
}

describe("CoreIndexer live receipts (EXPLORER_LIVE_RECEIPTS)", () => {
  const windowConfig = (liveReceipts: boolean) => ({
    chainId: 4663,
    confirmations: 2,
    pollIntervalMs: 1000,
    maxBlocksPerTick: 4,
    backfillBlocks: 10,
    historyBackfillBlocks: 0,
    receiptConcurrency: 2,
    blockConcurrency: 2,
    maxLagBlocks: 0,
    resolveBytecode: false,
    liveReceipts,
  });

  /** The block's logs as a range-getLogs result (what the synthesized path reads). */
  function rangeLogs(receipts: Record<string, RpcReceipt>): Log[] {
    return Object.values(receipts).flatMap((r) =>
      r.logs.map(
        (l) =>
          ({
            address: l.address,
            topics: l.topics,
            data: l.data,
            index: l.index,
            transactionHash: r.hash,
            blockNumber: 100,
          }) as unknown as Log,
      ),
    );
  }

  it("routes prepareWindow to real per-block receipts and skips the range getLogs", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    const list = Object.values(receipts);
    let logCalls = 0;
    let receiptCalls = 0;
    const client = {
      ...fakeClient({ head: 105, blocks: { 100: block } }),
      getLogs: async () => {
        logCalls++;
        return [];
      },
      getBlockReceipts: async (n: number) => {
        receiptCalls++;
        return n === 100 ? list : null;
      },
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, windowConfig(true), env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const prepared = await seam.prepareWindow(100, 100, { advanceLiveWatermark: true });
    expect(prepared).not.toBeNull();
    const result = await seam.commitWindow(prepared);
    expect(result.count).toBe(1);

    expect(receiptCalls).toBe(1);
    // Receipts carry their own logs — the range getLogs must not be issued.
    expect(logCalls).toBe(0);
    // Receipt-only fields land at ingest instead of waiting on the enricher.
    const tx1 = await env.explorer.transactions.get("0xtx1");
    expect(tx1?.status).toBe(1);
    expect(tx1?.gasUsed).toBe("51000");
    expect(tx1?.fee).toBe("510000");
    expect(await env.explorer.tokenTransfers.byTx("0xtx1", 100)).toHaveLength(2);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(100);
  });

  it("falls back to synthesized receipts for a block whose receipts fail", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    let logCalls = 0;
    const client = {
      ...fakeClient({ head: 105, blocks: { 100: block } }),
      getLogs: async () => {
        logCalls++;
        return rangeLogs(receipts);
      },
      // Receipts are down entirely: block-level throws, per-tx has nothing.
      getBlockReceipts: async () => {
        throw new Error("receipts unavailable");
      },
      getTransactionReceipt: async () => null,
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, windowConfig(true), env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const prepared = await seam.prepareWindow(100, 100, { advanceLiveWatermark: true });
    expect(prepared).not.toBeNull();
    await seam.commitWindow(prepared);

    // Degraded, not stalled: the window still lands via range logs...
    expect(logCalls).toBeGreaterThan(0);
    expect(await env.explorer.transactions.count()).toBe(2);
    expect(await env.explorer.tokenTransfers.byTx("0xtx1", 100)).toHaveLength(2);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(100);
    // ...with receipt-only fields null (the enricher's job), like the fast path.
    const tx1 = await env.explorer.transactions.get("0xtx1");
    expect(tx1).toBeDefined();
    expect(tx1?.status ?? null).toBeNull();
    expect(tx1?.gasUsed ?? null).toBeNull();
  });

  it("never fetches receipts on the window path when the flag is off (default)", async () => {
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    let receiptCalls = 0;
    const client = {
      ...fakeClient({ head: 105, blocks: { 100: block } }),
      getLogs: async () => rangeLogs(receipts),
      getBlockReceipts: async () => {
        receiptCalls++;
        return Object.values(receipts);
      },
      getTransactionReceipt: async () => {
        receiptCalls++;
        return null;
      },
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, windowConfig(false), env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;

    const prepared = await seam.prepareWindow(100, 100, { advanceLiveWatermark: true });
    await seam.commitWindow(prepared);

    expect(receiptCalls).toBe(0);
    expect(await env.explorer.transactions.count()).toBe(2);
  });
});

describe("CoreIndexer token metadata batching", () => {
  const TOKEN_2 = "0x5555555555555555555555555555555555555555";
  const LATE_TOKEN = "0x6666666666666666666666666666666666666666";

  const batchConfig = {
    chainId: 4663,
    confirmations: 2,
    pollIntervalMs: 1000,
    maxBlocksPerTick: 8,
    backfillBlocks: 10,
    historyBackfillBlocks: 0,
    receiptConcurrency: 2,
    blockConcurrency: 2,
    maxLagBlocks: 0,
    resolveBytecode: false,
  };

  function tokenRow(address: string, symbol: string): Token {
    return {
      address,
      symbol,
      name: `${symbol} Token`,
      decimals: 18,
      totalSupply: "0",
      firstSeenBlock: 1,
      logoUrl: "",
    };
  }

  /** A block whose single tx emits one ERC-20 Transfer log per listed token. */
  function transferBlock(number: number, tokenList: string[]) {
    const txHash = `0xtxb${number}`;
    const receiptLogs = tokenList.map((token, i) => ({
      address: token,
      topics: [TRANSFER_TOPIC, topic(WALLET_A), topic(WALLET_B)],
      data: uint(500n),
      index: i,
    }));
    const logs = receiptLogs.map(
      (l) => ({ ...l, transactionHash: txHash, blockNumber: number }) as unknown as Log,
    );
    const block: RpcBlock = {
      number,
      hash: `0xb${number}`,
      parentHash: `0xb${number - 1}`,
      timestamp: 1_700_000_000 + number,
      miner: "0x9999999999999999999999999999999999999999",
      gasUsed: 21000n,
      gasLimit: 30_000_000n,
      baseFeePerGas: 7n,
      transactions: [
        {
          hash: txHash,
          from: WALLET_A,
          to: WALLET_B,
          value: 0n,
          nonce: number,
          gasLimit: 60000n,
          gasPrice: 10n,
          maxFeePerGas: null,
          maxPriorityFeePerGas: null,
          type: 0,
          data: "0x",
          index: 0,
        },
      ],
    };
    const receipt: RpcReceipt = {
      hash: txHash,
      status: 1,
      gasUsed: 21000n,
      effectiveGasPrice: 10n,
      contractAddress: null,
      logs: receiptLogs,
    };
    return { block, logs, txHash, receipt };
  }

  /** Counting proxy over the real tokens repo — pins how often decode hits it. */
  function countingTokens(env: ReturnType<typeof makeEnv>) {
    const calls = { get: 0, getMany: 0 };
    const tokens = {
      ...env.repos.tokens,
      get: async (a: string) => {
        calls.get++;
        return env.repos.tokens.get(a);
      },
      getMany: async (addrs: string[]) => {
        calls.getMany++;
        return env.repos.tokens.getMany(addrs);
      },
    };
    return { tokens, calls };
  }

  /** Window-path setup: synthesized receipts from range logs (the hosted-RPC hot path). */
  function makeBatchEnv(blocks: Record<number, RpcBlock>, logs: Log[]) {
    const env = makeEnv();
    const { tokens, calls } = countingTokens(env);
    const client = {
      ...fakeClient({ head: 1000, blocks }),
      getLogs: async (f: { fromBlock: number; toBlock: number }) =>
        logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock),
    };
    const indexer = new CoreIndexer(client, env.explorer, tokens, batchConfig, env.logger);
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;
    return { env, indexer, seam, calls };
  }

  it("fetches token metadata once per window via getMany, regardless of log count", async () => {
    const b100 = transferBlock(100, [TOKEN, TOKEN_2, TOKEN]);
    const b101 = transferBlock(101, [TOKEN_2, TOKEN]);
    const b102 = transferBlock(102, [TOKEN, TOKEN_2, TOKEN_2]);
    const { env, seam, calls } = makeBatchEnv(
      { 100: b100.block, 101: b101.block, 102: b102.block },
      [...b100.logs, ...b101.logs, ...b102.logs],
    );
    await env.repos.tokens.upsert(tokenRow(TOKEN, "TKA"));
    await env.repos.tokens.upsert(tokenRow(TOKEN_2, "TKB"));

    const prepared = await seam.prepareWindow(100, 102, { advanceLiveWatermark: true });
    expect(prepared).not.toBeNull();
    await seam.commitWindow(prepared);

    // 8 Transfer logs across 3 blocks -> ONE batched lookup, zero point-gets.
    expect(calls.getMany).toBe(1);
    expect(calls.get).toBe(0);
    // The batched metadata still lands on the stored transfer rows.
    const rows = await env.explorer.tokenTransfers.byTx(b100.txHash, 100);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.symbol === "TKA" || r.symbol === "TKB")).toBe(true);
    expect(rows.every((r) => r.decimals === 18)).toBe(true);
  });

  it("serves hot tokens from the LRU on later windows without touching the repo", async () => {
    const b100 = transferBlock(100, [TOKEN]);
    const b101 = transferBlock(101, [TOKEN]);
    const { env, seam, calls } = makeBatchEnv(
      { 100: b100.block, 101: b101.block },
      [...b100.logs, ...b101.logs],
    );
    await env.repos.tokens.upsert(tokenRow(TOKEN, "TKA"));

    await seam.commitWindow(await seam.prepareWindow(100, 100, { advanceLiveWatermark: true }));
    expect(calls.getMany).toBe(1);

    // Second window re-references the same token: LRU hit, no repo call at all.
    await seam.commitWindow(await seam.prepareWindow(101, 101, { advanceLiveWatermark: true }));
    expect(calls.getMany).toBe(1);
    expect(calls.get).toBe(0);
    const rows = await env.explorer.tokenTransfers.byTx(b101.txHash, 101);
    expect(rows[0]?.symbol).toBe("TKA");
  });

  it("re-checks unknown tokens next window so a later upsert is picked up (no stale miss)", async () => {
    const b100 = transferBlock(100, [LATE_TOKEN]);
    const b101 = transferBlock(101, [LATE_TOKEN]);
    const { env, seam, calls } = makeBatchEnv(
      { 100: b100.block, 101: b101.block },
      [...b100.logs, ...b101.logs],
    );

    await seam.commitWindow(await seam.prepareWindow(100, 100, { advanceLiveWatermark: true }));
    expect(calls.getMany).toBe(1);
    const before = await env.explorer.tokenTransfers.byTx(b100.txHash, 100);
    expect(before[0]?.symbol ?? null).toBeNull();

    // Metadata resolves out-of-band (TokenMetadataService) between windows. The
    // miss must NOT have been cached: the next window's single batched call
    // re-checks the address and picks up the fresh row.
    await env.repos.tokens.upsert(tokenRow(LATE_TOKEN, "LATE"));
    await seam.commitWindow(await seam.prepareWindow(101, 101, { advanceLiveWatermark: true }));
    expect(calls.getMany).toBe(2);
    const after = await env.explorer.tokenTransfers.byTx(b101.txHash, 101);
    expect(after[0]?.symbol).toBe("LATE");
  });

  it("keeps the one-off ingestBlock path to one batched lookup per block", async () => {
    const env = makeEnv();
    const { tokens, calls } = countingTokens(env);
    const b = transferBlock(100, [TOKEN, TOKEN_2]);
    const client = fakeClient({
      head: 1000,
      blocks: { 100: b.block },
      receipts: { [b.txHash]: b.receipt },
    });
    const indexer = new CoreIndexer(client, env.explorer, tokens, batchConfig, env.logger);
    await env.repos.tokens.upsert(tokenRow(TOKEN, "TKA"));

    await indexer.ingestBlock(100);

    expect(calls.getMany).toBe(1);
    expect(calls.get).toBe(0);
    const rows = await env.explorer.tokenTransfers.byTx(b.txHash, 100);
    expect(rows.find((r) => r.token === TOKEN)?.symbol).toBe("TKA");
  });

  it("bounds the cache at 5000 entries, evicting least-recently-used first", () => {
    const { indexer } = makeIndexer();
    interface CacheSeam {
      tokenCachePut(addr: string, token: Token): void;
      tokenCacheGet(addr: string): Token | undefined;
      tokenMetaCache: Map<string, Token>;
    }
    const seam = indexer as unknown as CacheSeam;
    for (let i = 0; i < 5000; i++) seam.tokenCachePut(`0x${i}`, tokenRow(`0x${i}`, "T"));
    expect(seam.tokenMetaCache.size).toBe(5000);
    // Touch the oldest entry so it becomes most-recent, then overflow by one.
    expect(seam.tokenCacheGet("0x0")).toBeDefined();
    seam.tokenCachePut("0xoverflow", tokenRow("0xoverflow", "T"));
    expect(seam.tokenMetaCache.size).toBe(5000);
    // "0x1" (the least-recently-used after the touch) was evicted; "0x0" survives.
    expect(seam.tokenMetaCache.has("0x1")).toBe(false);
    expect(seam.tokenCacheGet("0x0")).toBeDefined();
  });
});

describe("CoreIndexer fast-forward guards (2026-08-12 incident)", () => {
  /** Seam over the private members the live loop drives. */
  interface JumpSeam extends WindowSeam {
    liveGeneration: number;
    livePrefetch: Promise<unknown> | null;
    planLiveWindow(): Promise<{ from: number; to: number } | null>;
    seedIngestCounter(): Promise<void>;
  }

  const jumpConfig = {
    chainId: 4663,
    confirmations: 2,
    pollIntervalMs: 1000,
    maxBlocksPerTick: 4,
    backfillBlocks: 10,
    historyBackfillBlocks: 0,
    receiptConcurrency: 2,
    blockConcurrency: 2,
    maxLagBlocks: 50,
    resolveBytecode: false,
  };

  /** Minimal empty block — these tests care about watermarks, not decoding. */
  function emptyBlock(number: number): RpcBlock {
    return {
      number,
      hash: `0xb${number}`,
      parentHash: `0xb${number - 1}`,
      timestamp: 1_700_000_000 + number,
      miner: "0x9999999999999999999999999999999999999999",
      gasUsed: 0n,
      gasLimit: 30_000_000n,
      baseFeePerGas: 7n,
      transactions: [],
    };
  }

  function makeJumpEnv(blockNumbers: number[], initialHead: number) {
    const env = makeEnv();
    const blocks: Record<number, RpcBlock> = {};
    for (const n of blockNumbers) blocks[n] = emptyBlock(n);
    const headBox = { head: initialHead };
    const client = {
      ...fakeClient({ blocks }),
      getBlockNumber: async () => headBox.head,
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, jumpConfig, env.logger);
    const seam = indexer as unknown as JumpSeam;
    seam.running = true;
    return { env, seam, headBox };
  }

  async function ingestCounter(env: ReturnType<typeof makeEnv>): Promise<number | null> {
    const raw = await env.explorer.meta.get(META_EXPLORER_INGEST_BLOCKS);
    if (!raw) return null;
    return (JSON.parse(raw) as ExplorerIngestCounter).total;
  }

  it("a stale in-flight window commits its data but cannot regress the jumped watermark", async () => {
    const { env, seam, headBox } = makeJumpEnv([100, 101], 105);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);

    // Window [100, 101] goes in flight under generation 0.
    const inFlight = await seam.prepareWindow(100, 101, { advanceLiveWatermark: true });
    expect(inFlight).not.toBeNull();

    // Head explodes past the valve while the window is in flight → fast-forward:
    // target = 9998, jumpTo = 9998 - backfillBlocks(10) = 9988, watermark 9987.
    headBox.head = 10_000;
    expect(await seam.planLiveWindow()).toBeNull();
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(9987);

    // The incident race: the stale window's commit used to write its (old) end
    // block back over the jumped watermark, re-arming the jump seconds later.
    const result = await seam.commitWindow(inFlight);
    expect(result.count).toBe(2);
    // Data landed (harmless, deduped)...
    expect(await env.explorer.blocks.count()).toBe(2);
    // ...but the watermark did NOT move backward.
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(9987);
  });

  it("max() guard holds even for a current-generation window (no jump involved)", async () => {
    const { env, seam } = makeJumpEnv([100, 101], 105);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);
    const prepared = await seam.prepareWindow(100, 101, { advanceLiveWatermark: true });

    // Watermark advanced past the window by some other means (restart artifact,
    // operator action) — the commit must keep its data and leave it alone.
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 5000);
    await seam.commitWindow(prepared);
    expect(await env.explorer.blocks.count()).toBe(2);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(5000);
  });

  it("a normal live commit still advances the watermark", async () => {
    const { env, seam } = makeJumpEnv([100, 101], 105);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);
    const prepared = await seam.prepareWindow(100, 101, { advanceLiveWatermark: true });
    await seam.commitWindow(prepared);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(101);
  });

  it("the jump invalidates the pending prefetch and bumps the live generation", async () => {
    const { env, seam, headBox } = makeJumpEnv([100, 101], 105);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);

    // The loop's pipelined next-window fetch is pending on the instance.
    seam.livePrefetch = seam.prepareWindow(100, 101, { advanceLiveWatermark: true });
    expect(seam.liveGeneration).toBe(0);

    headBox.head = 10_000;
    expect(await seam.planLiveWindow()).toBeNull();

    // Jump path: prefetch dropped (the loop replans from the jumped watermark
    // instead of committing a window below it) and the generation moved on.
    expect(seam.livePrefetch).toBeNull();
    expect(seam.liveGeneration).toBe(1);
  });

  it("flushes the cumulative outcome counter with live commits only", async () => {
    const { env, seam } = makeJumpEnv([100, 101, 102, 103, 200, 201], 300);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);
    expect(await ingestCounter(env)).toBeNull();

    // Live commit of 2 blocks → counter 2; another → 4.
    await seam.commitWindow(await seam.prepareWindow(100, 101, { advanceLiveWatermark: true }));
    expect(await ingestCounter(env)).toBe(2);
    await seam.commitWindow(await seam.prepareWindow(102, 103, { advanceLiveWatermark: true }));
    expect(await ingestCounter(env)).toBe(4);

    // History-backfill windows land rows but must NOT feed the LIVE outcome
    // counter — a churning history walk would otherwise mask a frozen live tail.
    await seam.commitWindow(await seam.prepareWindow(200, 201, { advanceLiveWatermark: false }));
    expect(await ingestCounter(env)).toBe(4);
  });

  it("stale-generation commits still count toward the outcome counter (rows landed)", async () => {
    const { env, seam, headBox } = makeJumpEnv([100, 101], 105);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);
    const inFlight = await seam.prepareWindow(100, 101, { advanceLiveWatermark: true });
    headBox.head = 10_000;
    await seam.planLiveWindow(); // jump → generation 1
    await seam.commitWindow(inFlight);
    expect(await ingestCounter(env)).toBe(2);
  });

  it("seeds the persisted counter baseline so restarts keep accumulating", async () => {
    const { env, seam } = makeJumpEnv([100, 101], 105);
    await env.explorer.meta.set(
      META_EXPLORER_INGEST_BLOCKS,
      JSON.stringify({ total: 40, updatedAt: 1 } satisfies ExplorerIngestCounter),
    );
    await seam.seedIngestCounter();
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);
    await seam.commitWindow(await seam.prepareWindow(100, 101, { advanceLiveWatermark: true }));
    expect(await ingestCounter(env)).toBe(42);
  });
});

describe("RelationshipAggregator", () => {
  it("rolls back deltas when the watermark write fails and retries exactly once", async () => {
    const { env, indexer, client } = makeIndexer();
    await indexer.ingestBlock(100);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    const original = env.explorer.meta.setNumber.bind(env.explorer.meta);
    const fail = vi.spyOn(env.explorer.meta, "setNumber").mockImplementation(async (key, value) => {
      if (key === META_REL_BLOCK) throw new Error("watermark unavailable");
      await original(key, value);
    });
    await expect(agg.runOnce()).rejects.toThrow("watermark unavailable");
    expect(await env.explorer.relationships.outbound(WALLET_A, 10)).toEqual([]);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBeUndefined();
    fail.mockRestore();
    await agg.runOnce();
    expect((await env.explorer.relationships.outbound(WALLET_A, 10)).find(r => r.dst === TOKEN)?.txCount).toBe(1);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBe(100);
    env.db.close();
  });

  it("holds source commits behind an in-flight sweep and captures the advanced boundary", async () => {
    const { env, indexer, client } = makeIndexer();
    modelPostgresTransactions(env);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const next = vi.spyOn(env.explorer.relationships, "nextDataBlock").mockResolvedValue(100);
    const original = env.explorer.relationships.aggregateTxRange.bind(env.explorer.relationships);
    const aggregate = vi.spyOn(env.explorer.relationships, "aggregateTxRange").mockImplementation(async (from, to) => {
      ready(); await gate; return original(from, to);
    });
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    const pass = agg.runOnce();
    await entered;
    let captured = -1;
    const source = indexer.ingestBlock(100, (watermark) => { captured = watermark; });
    // Source fetch/decode is allowed, but no rows may become visible between
    // the sweep's transaction and transfer reads: the source has time to
    // fetch, decode and reach its commit, and must find the lock held.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await env.explorer.transactions.count()).toBe(0);
    release();
    await pass;
    expect(await source).toBe(true);
    expect(captured).toBe(150);
    next.mockRestore(); aggregate.mockRestore();
    await agg.aggregateRange(100, 100);
    expect((await env.explorer.relationships.outbound(WALLET_A, 10)).find(r => r.dst === TOKEN)?.txCount).toBe(1);
    env.db.close();
  });

  it("lets the sweep observe an entire source commit that acquired coverage first", async () => {
    const { env, indexer, client } = makeIndexer();
    modelPostgresTransactions(env);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = env.explorer.blocks.upsertMany.bind(env.explorer.blocks);
    const persist = vi.spyOn(env.explorer.blocks, "upsertMany").mockImplementation(async (blocks) => {
      const inserted = await original(blocks); ready(); await gate; return inserted;
    });
    const source = indexer.ingestBlock(100);
    await entered;
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    const pass = agg.runOnce();
    // The source is parked mid-commit, its blocks row written and its
    // transactions not yet: the pass has time to run ahead of it, and must
    // find the lock held.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await source;
    expect(await pass).toBe(1);
    persist.mockRestore();
    const outbound = await env.explorer.relationships.outbound(WALLET_A, 10);
    expect(outbound.find(r => r.dst === TOKEN)?.txCount).toBe(1);
    expect(outbound.find(r => r.dst === WALLET_B)?.tokenTransferCount).toBe(1);
    env.db.close();
  });

  it("serializes concurrent forward passes", async () => {
    const { env, indexer, client } = makeIndexer();
    modelPostgresTransactions(env);
    await indexer.ingestBlock(100);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    expect(await Promise.all([agg.runOnce(), agg.runOnce()])).toEqual([1, 0]);
    expect((await env.explorer.relationships.outbound(WALLET_A, 10)).find(r => r.dst === TOKEN)?.txCount).toBe(1);
    env.db.close();
  });

  it("leaves repaired blocks ahead of the coverage watermark to the forward sweep", async () => {
    const calls: number[][] = [];
    const { env, indexer, client } = makeIndexer({ onHistoryRangePersisted: async (from, to) => { calls.push([from, to]); } });
    await env.explorer.meta.setNumber(META_REL_BLOCK, 50);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    (indexer as unknown as WindowSeam).running = true;
    expect(await indexer.healRange(100, 100)).toBe(true);
    expect(calls).toEqual([]);
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    await agg.runOnce();
    expect((await env.explorer.relationships.outbound(WALLET_A, 10)).find(r => r.dst === TOKEN)?.txCount).toBe(1);
    env.db.close();
  });

  it("repairs novel blocks behind the coverage watermark once", async () => {
    let complete!: () => void;
    const done = new Promise<void>((resolve) => { complete = resolve; });
    const { env, indexer, client } = makeIndexer({ onHistoryRangePersisted: async (from, to) => {
      await agg.aggregateRange(from, to); complete();
    } });
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    await env.explorer.meta.setNumber(META_REL_BLOCK, 150);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    (indexer as unknown as WindowSeam).running = true;
    expect(await indexer.healRange(100, 100)).toBe(true);
    await done;
    (indexer as unknown as WindowSeam).running = true;
    expect(await indexer.healRange(100, 100)).toBe(true);
    expect(await agg.runOnce()).toBe(0);
    expect((await env.explorer.relationships.outbound(WALLET_A, 10)).find(r => r.dst === TOKEN)?.txCount).toBe(1);
    env.db.close();
  });

  it("lets a live window commit under a parked sweep pass while a history window waits its turn", async () => {
    const { env, indexer, client } = makeIndexer();
    const seam = indexer as unknown as WindowSeam;
    seam.running = true;
    // SQLite's transaction gate alone would queue the live window behind the
    // pass's open transaction; on Postgres-like transactions the coverage
    // lock is the only thing left that could hold a window back.
    modelPostgresTransactions(env);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 99);
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { ready = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const next = vi.spyOn(env.explorer.relationships, "nextDataBlock").mockResolvedValue(90);
    const original = env.explorer.relationships.aggregateTxRange.bind(env.explorer.relationships);
    const aggregate = vi.spyOn(env.explorer.relationships, "aggregateTxRange").mockImplementation(async (from, to) => {
      ready(); await gate; return original(from, to);
    });
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    const pass = agg.runOnce(); // [90, 99], parked inside aggregateTxRange holding the coverage lock
    await entered;

    let historyLanded = false;
    const history = seam
      .commitWindow(await seam.prepareWindow(100, 100, { advanceLiveWatermark: false }))
      .then((result) => { historyLanded = true; return result; });
    const live = seam.commitWindow(await seam.prepareWindow(100, 100, { advanceLiveWatermark: true }));
    let timer: NodeJS.Timeout | undefined;
    const stuck = new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still waiting"), 1000); });
    expect(await Promise.race([live.then(() => "committed"), stuck])).toBe("committed");
    clearTimeout(timer);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)).toBe(100);
    // The history window is a source commit: it stays queued behind the pass.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(historyLanded).toBe(false);

    release();
    expect(await pass).toBe(10);
    // It read the watermark the pass committed; block 100 was already the
    // live window's, so it brings nothing novel and nothing for its hook.
    const landed = await history;
    expect(landed.preRelWatermark).toBe(99);
    expect(landed.novel).toEqual([]);
    // Only live commits move the outcome counter, so the history window that
    // waited across the live commit cannot write a stale total back.
    await seam.commitWindow(await seam.prepareWindow(100, 100, { advanceLiveWatermark: true }));
    const counter = JSON.parse((await env.explorer.meta.get(META_EXPLORER_INGEST_BLOCKS)) ?? "{}") as ExplorerIngestCounter;
    expect(counter.total).toBe(2);

    // The live block is the sweep's, counted once by its next pass.
    next.mockRestore(); aggregate.mockRestore();
    expect(await agg.runOnce()).toBe(1);
    expect((await env.explorer.relationships.outbound(WALLET_A, 10)).find(r => r.dst === TOKEN)?.txCount).toBe(1);
    env.db.close();
  });

  it("counts a block healed above the watermark once, by the sweep, after the lag gate reopens", async () => {
    // Recovery after a live-tail fast-forward: the sweep is lag-gated with
    // its watermark below the owed range, and the healer (its own gate,
    // checked every 5 s) heals part of that range first.
    let head = 1_000; // 850 behind an explorer tail at 150: past the 500 pause line
    const gateClient = { ...fakeClient({}), getBlockNumber: async () => head };
    const hooked: Array<[number, number]> = [];
    const { env, indexer } = makeIndexer({
      onHistoryRangePersisted: async (from, to) => {
        hooked.push([from, to]);
        await agg.aggregateRange(from, to);
      },
    });
    const agg = new RelationshipAggregator(env.explorer, gateClient, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    await env.explorer.meta.setNumber(META_REL_BLOCK, 50);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    (indexer as unknown as WindowSeam).running = true;
    const txCount = async () =>
      (await env.explorer.relationships.outbound(WALLET_A, 10)).find((r) => r.dst === TOKEN)?.txCount ?? 0;

    expect(await agg.runOnce()).toBe(0); // gated: the watermark stays at 50
    expect(await indexer.healRange(100, 100)).toBe(true);
    // Block 100 is above the watermark the heal read, so its hook leaves it to the sweep.
    expect(hooked).toEqual([]);
    expect(await txCount()).toBe(0);

    head = 400; // 250 behind: still paused (sticky)
    expect(await agg.runTick()).toBe(0);
    head = 150; // within budget: the sweep resumes at 51, skips to block 100 and counts it
    expect(await agg.runTick()).toBe(51);
    expect(await txCount()).toBe(1);

    // Nothing counts it again: a re-heal finds it indexed, and the sweep has passed it.
    expect(await indexer.healRange(100, 100)).toBe(true);
    expect(await agg.runTick()).toBe(0);
    expect(hooked).toEqual([]);
    expect(await txCount()).toBe(1);
    env.db.close();
  });

  it("gives the history walk's hook only the novel blocks at or below the watermark its commit read", async () => {
    // A cold start, or a rebuild that reset explorerRelBlock, while the sweep
    // is behind: the walk commits one window, [99, 100], across the sweep's
    // watermark (99). The sweep passed block 99 while it was absent, so it is
    // the hook's; block 100 is the sweep's.
    const hooked: Array<[number, number]> = [];
    const aggregations: Promise<void>[] = [];
    const { env, indexer, client, block } = makeIndexer({
      historyBackfillBlocks: 6, // head 105: the walk's floor is 99
      onHistoryRangePersisted: (from, to) => {
        hooked.push([from, to]);
        const run = agg.aggregateRange(from, to);
        aggregations.push(run);
        return run;
      },
    });
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
    // Block 99 holds one transaction, B -> A, an edge block 100 does not have.
    const block99: RpcBlock = {
      ...block,
      number: 99,
      hash: "0xa99",
      parentHash: "0xa98",
      transactions: [{ ...block.transactions[0], hash: "0xtx99", from: WALLET_B, to: WALLET_A, data: "0x" }],
    };
    const fetchBlock = client.getBlockWithTransactions.bind(client);
    vi.spyOn(client, "getBlockWithTransactions").mockImplementation(async (n: number) =>
      n === 99 ? block99 : fetchBlock(n),
    );
    await env.explorer.meta.setNumber(META_REL_BLOCK, 99);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 150);
    await env.explorer.meta.setNumber(META_EXPLORER_BACKFILL_FLOOR, 101); // the walk resumes at 100
    const seam = indexer as unknown as HistorySeam;
    seam.running = true;
    seam.historySleep = async () => {};
    const edge = async (src: string, dst: string) =>
      (await env.explorer.relationships.outbound(src, 10)).find((r) => r.dst === dst)?.txCount ?? 0;

    await seam.historyBackfillLoop();
    await Promise.all(aggregations);
    expect(await env.explorer.meta.getNumber(META_EXPLORER_BACKFILL_FLOOR)).toBe(99);
    expect(hooked).toEqual([[99, 99]]);
    expect(await edge(WALLET_B, WALLET_A)).toBe(1);
    expect(await edge(WALLET_A, TOKEN)).toBe(0);

    // The sweep resumes at 100 and counts it once; block 99 stays counted once.
    expect(await agg.runOnce()).toBe(51);
    expect(await edge(WALLET_A, TOKEN)).toBe(1);
    expect(await edge(WALLET_B, WALLET_A)).toBe(1);
    env.db.close();
  });

  it("caps every pass at 500 blocks and runs a tick's configured chunk as consecutive passes", async () => {
    const { env, client } = makeIndexer();
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 1_300);
    // Data at every block from 100 up, so only the span or the tail ends a pass.
    vi.spyOn(env.explorer.relationships, "nextDataBlock").mockImplementation(async (from) => Math.max(from, 100));
    const passes: Array<[number, number]> = [];
    vi.spyOn(env.explorer.relationships, "aggregateTxRange").mockImplementation(async (from, to) => {
      passes.push([from, to]);
      return [];
    });
    const transactions = vi.spyOn(env.explorer, "transaction");
    // The box runs EXPLORER_REL_CHUNK_BLOCKS=5000.
    const agg = new RelationshipAggregator(env.explorer, client, { intervalMs: 1000, chunkBlocks: 5_000 }, env.logger);

    expect(await agg.runOnce()).toBe(MAX_PASS_BLOCKS);
    expect(passes).toEqual([[100, 599]]);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBe(599);

    // A tick keeps going in 500-block passes and stops at the short one that
    // reaches the tail, without an empty pass after it.
    expect(await agg.runTick()).toBe(701);
    expect(passes).toEqual([[100, 599], [600, 1_099], [1_100, 1_300]]);
    expect(transactions).toHaveBeenCalledTimes(3);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBe(1_300);
    env.db.close();
  });

  it("ends a tick at its configured chunk, at the next pass once the tail falls behind, and after stop()", async () => {
    const { env } = makeIndexer();
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 5_000);
    let head = 5_000;
    const gateClient = { ...fakeClient({}), getBlockNumber: async () => head };
    vi.spyOn(env.explorer.relationships, "nextDataBlock").mockImplementation(async (from) => Math.max(from, 100));
    const passes: Array<[number, number]> = [];
    const aggregate = vi.spyOn(env.explorer.relationships, "aggregateTxRange").mockImplementation(async (from, to) => {
      passes.push([from, to]);
      return [];
    });
    const agg = new RelationshipAggregator(env.explorer, gateClient, { intervalMs: 1000, chunkBlocks: 1_200 }, env.logger);

    // 1,200 blocks: two full passes and a 200-block remainder.
    expect(await agg.runTick()).toBe(1_200);
    expect(passes).toEqual([[100, 599], [600, 1_099], [1_100, 1_299]]);

    // The tail falls 600 behind during the next tick's first pass: the
    // second pass finds the gate closed, and the tick ends with the
    // watermark where that first pass left it.
    passes.length = 0;
    aggregate.mockImplementation(async (from, to) => {
      passes.push([from, to]);
      head = 5_600;
      return [];
    });
    expect(await agg.runTick()).toBe(MAX_PASS_BLOCKS);
    expect(passes).toEqual([[1_300, 1_799]]);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBe(1_799);

    head = 5_000;
    await agg.stop();
    expect(await agg.runTick()).toBe(0);
    expect(passes).toEqual([[1_300, 1_799]]);
    env.db.close();
  });

  it("builds directional counterparty aggregates from indexed data", async () => {
    const { env, indexer, client } = makeIndexer();
    await indexer.ingestBlock(100);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);

    const agg = new RelationshipAggregator(
      env.explorer,
      client,
      { intervalMs: 1000, chunkBlocks: 500 },
      env.logger,
    );
    const processed = await agg.runOnce();
    expect(processed).toBeGreaterThan(0);

    // A -> TOKEN relationship exists (tx1 called the token contract).
    const outbound = await env.explorer.relationships.outbound(WALLET_A, 10);
    const toToken = outbound.find((r) => r.dst === TOKEN);
    expect(toToken).toBeDefined();
    expect(toToken!.txCount).toBe(1);
    expect(toToken!.contractCalls).toBeGreaterThan(0);
    // A -> B relationship exists (ERC-20 transfer A->B inside tx1).
    const toB = outbound.find((r) => r.dst === WALLET_B);
    expect(toB).toBeDefined();
    expect(toB!.tokenTransferCount).toBeGreaterThan(0);

    // Idempotency: re-running the same watermark range does nothing new.
    const again = await agg.runOnce();
    expect(again).toBe(0);
    const outbound2 = await env.explorer.relationships.outbound(WALLET_A, 10);
    expect(outbound2.find((r) => r.dst === TOKEN)!.txCount).toBe(1);
  });

  it("defers without touching the watermark while the explorer tail is behind (sticky), then catches up", async () => {
    const { env, indexer } = makeIndexer();
    await indexer.ingestBlock(100);
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 100);

    // Head is mutable so one aggregator can walk the whole hysteresis cycle.
    let head = 1_000; // 900 behind — past the 500 pause line
    const gateClient = { ...fakeClient({}), getBlockNumber: async () => head };
    const agg = new RelationshipAggregator(
      env.explorer,
      gateClient,
      { intervalMs: 1000, chunkBlocks: 500 },
      env.logger,
    );

    // Gated: nothing aggregated, and — the exactly-once contract — the
    // watermark is NOT moved. The deferred range stays queued behind it.
    expect(await agg.runOnce()).toBe(0);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBeUndefined();
    expect(await env.explorer.relationships.outbound(WALLET_A, 10)).toHaveLength(0);

    // Sticky: 300 behind is under the pause line but above the 150 resume
    // floor — a paused aggregator must stay paused (no flapping).
    head = 400;
    expect(await agg.runOnce()).toBe(0);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBeUndefined();

    // Caught up: the very next pass drains the deferred range from last+1 —
    // deferral was a queue, not a discard.
    head = 150; // 50 behind — under the resume floor
    expect(await agg.runOnce()).toBeGreaterThan(0);
    expect(await env.explorer.meta.getNumber(META_REL_BLOCK)).toBe(100);
    const outbound = await env.explorer.relationships.outbound(WALLET_A, 10);
    expect(outbound.find((r) => r.dst === TOKEN)!.txCount).toBe(1);
  });
});

describe("CoreIndexer.healRange (explorer gap healer path)", () => {
  const healConfig = (liveReceipts: boolean) => ({
    chainId: 4663,
    confirmations: 2,
    pollIntervalMs: 1000,
    maxBlocksPerTick: 4,
    backfillBlocks: 10,
    historyBackfillBlocks: 0,
    receiptConcurrency: 2,
    blockConcurrency: 2,
    maxLagBlocks: 0,
    resolveBytecode: false,
    liveReceipts,
  });

  /** The block's logs as a range-getLogs result. */
  function logsOf(block: RpcBlock, receipts: Record<string, RpcReceipt>): Log[] {
    return Object.values(receipts).flatMap((r) =>
      r.logs.map(
        (l) =>
          ({
            address: l.address,
            topics: l.topics,
            data: l.data,
            index: l.index,
            transactionHash: r.hash,
            blockNumber: block.number,
          }) as unknown as Log,
      ),
    );
  }

  it("returns false and commits nothing when a block inside the window fetches as null", async () => {
    // prepareWindow keeps the longest contiguous run ending at `to`; a hole at
    // 101 would otherwise commit [102, 103], report success, and let the healer
    // advance past 100–101 unhealed and unrecorded (review, 2026-10-06).
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    const at = (n: number): RpcBlock => ({ ...block, number: n, hash: `0xb${n}`, parentHash: `0xb${n - 1}` });
    const client = {
      ...fakeClient({ head: 200, blocks: { 100: at(100), 102: at(102), 103: at(103) } }),
      getLogs: async () => logsOf(block, receipts),
    };
    const indexer = new CoreIndexer(client, env.explorer, env.repos.tokens, healConfig(false), env.logger);
    (indexer as unknown as WindowSeam).running = true;

    expect(await indexer.healRange(100, 103)).toBe(false);
    expect(await env.explorer.transactions.count()).toBe(0);
    expect(await env.explorer.blocks.count()).toBe(0);
  });

  it("reads the whole window through `via` when given, never touching the node client", async () => {
    // The gap healer's fallback RPC: a block the node cannot serve (hash-keyed
    // records missing, 2026-10-06) is healed from a second endpoint.
    const env = makeEnv();
    const { block, receipts } = buildBlock();
    const nodeCalls = { blocks: 0, logs: 0, receipts: 0 };
    const node = {
      ...fakeClient({ head: 200, blocks: { 100: block } }),
      getBlockWithTransactions: async () => {
        nodeCalls.blocks++;
        return block;
      },
      getLogs: async () => {
        nodeCalls.logs++;
        throw new Error("block body not found");
      },
      getBlockReceipts: async () => {
        nodeCalls.receipts++;
        throw new Error("receipts length mismatch: 2 vs 0");
      },
      getTransactionReceipt: async () => null,
    };
    const viaCalls = { blocks: 0, logs: 0, receipts: 0 };
    const via = {
      ...fakeClient({ head: 200, blocks: { 100: block } }),
      getBlockWithTransactions: async () => {
        viaCalls.blocks++;
        return block;
      },
      getLogs: async () => {
        viaCalls.logs++;
        return logsOf(block, receipts);
      },
      getBlockReceipts: async () => {
        viaCalls.receipts++;
        return Object.values(receipts);
      },
    };
    const indexer = new CoreIndexer(node, env.explorer, env.repos.tokens, healConfig(true), env.logger);
    (indexer as unknown as WindowSeam).running = true;

    // Through the node the block cannot be healed at all...
    await expect(indexer.healRange(100, 100)).rejects.toThrow("block body not found");
    expect(await env.explorer.transactions.count()).toBe(0);
    // ...through `via` it heals, with receipt fields from the fallback's receipts.
    expect(await indexer.healRange(100, 100, via)).toBe(true);
    expect(viaCalls).toEqual({ blocks: 1, logs: 0, receipts: 1 });
    expect(nodeCalls.blocks).toBe(1); // only the earlier node attempt
    expect(await env.explorer.transactions.count()).toBe(2);
    expect((await env.explorer.transactions.get("0xtx1"))?.status).toBe(1);
  });
});

describe("CoreIndexer stop() in the middle of a window", () => {
  /**
   * The shutdown drain keeps the pools open until stop() resolves, so a window
   * that stop() cuts into still commits. The decode loop used to end at
   * stop(): the window then held only its first blocks while from/to still
   * spanned all of them, a heal reported success over blocks it never wrote
   * (and the healer retired them from its ledger), and the history walk stored
   * its floor, and logged itself complete, over the hole (review, 2026-10-07).
   */
  function emptyBlock(n: number): RpcBlock {
    return {
      number: n,
      hash: `0x${n.toString(16).padStart(64, "0")}`,
      parentHash: `0x${(n - 1).toString(16).padStart(64, "0")}`,
      timestamp: 1_700_000_000 + n,
      miner: "0x9999999999999999999999999999999999999999",
      gasUsed: 0n,
      gasLimit: 30_000_000n,
      baseFeePerGas: 7n,
      transactions: [],
    };
  }

  /** Blocks 1_000..1_063 on the chain: one 64-block window, the healer's chunk. */
  function windowIndexer(head: number, historyBackfillBlocks: number) {
    const env = makeEnv();
    const blocks: Record<number, RpcBlock> = {};
    for (let n = 1_000; n <= 1_063; n++) blocks[n] = emptyBlock(n);
    const indexer = new CoreIndexer(
      fakeClient({ head, blocks }),
      env.explorer,
      env.repos.tokens,
      {
        chainId: 4663,
        confirmations: 2,
        pollIntervalMs: 1000,
        maxBlocksPerTick: 64,
        backfillBlocks: 10,
        historyBackfillBlocks,
        receiptConcurrency: 2,
        blockConcurrency: 8,
        maxLagBlocks: 0,
        resolveBytecode: false,
      },
      env.logger,
    );
    return { env, indexer };
  }

  /** stop() as block `at` is decoded: where runShutdown lands when the signal arrives mid-window. */
  function stopWhileDecoding(indexer: CoreIndexer, at: number): () => Promise<void> | undefined {
    let stopping: Promise<void> | undefined;
    const decode = indexer.decodeBlock.bind(indexer);
    vi.spyOn(indexer, "decodeBlock").mockImplementation(async (block, receipts, meta) => {
      if (block.number === at && !stopping) stopping = indexer.stop();
      return decode(block, receipts, meta);
    });
    return () => stopping;
  }

  it("a heal reports success only once every block of its window is written", async () => {
    const { env, indexer } = windowIndexer(5_010, 0);
    (indexer as unknown as WindowSeam).running = true;
    const stopping = stopWhileDecoding(indexer, 1_010);

    expect(await indexer.healRange(1_000, 1_063)).toBe(true);
    expect(stopping()).toBeDefined();
    await stopping();
    expect(await env.explorer.blocks.countInRange(1_000, 1_063)).toBe(64);
    env.db.close();
  });

  it("the history walk's floor never passes blocks it did not write", async () => {
    const { env, indexer } = windowIndexer(1_070, 70); // head 1_070: the walk's floor is 1_000
    await env.explorer.meta.setNumber(META_EXPLORER_LAST_BLOCK, 1_070);
    await env.explorer.meta.setNumber(META_EXPLORER_BACKFILL_FLOOR, 1_064); // resumes at 1_063
    const seam = indexer as unknown as HistorySeam;
    seam.running = true;
    seam.historySleep = async () => {};
    const stopping = stopWhileDecoding(indexer, 1_016);

    await seam.historyBackfillLoop();
    expect(stopping()).toBeDefined();
    await stopping();
    expect(await env.explorer.meta.getNumber(META_EXPLORER_BACKFILL_FLOOR)).toBe(1_000);
    expect(await env.explorer.blocks.countInRange(1_000, 1_063)).toBe(64);
    env.db.close();
  });
});
