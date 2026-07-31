import { describe, expect, it, beforeEach } from "vitest";

import type { RpcBlock, RpcReceipt } from "../types";
import { fakeClient, makeEnv, topic, uint } from "../test/kit";
import { CoreIndexer, META_EXPLORER_LAST_BLOCK } from "../indexers/core/CoreIndexer";
import { RelationshipAggregator } from "../indexers/core/RelationshipAggregator";
import { TRANSFER_TOPIC } from "../indexers/core/decode";
import { ExplorerService } from "./ExplorerService";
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

async function setup() {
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

  const agg = new RelationshipAggregator(env.explorer, { intervalMs: 1000, chunkBlocks: 500 }, env.logger);
  await agg.runOnce();

  // Seed a token metadata row so classification returns TOKEN.
  await env.repos.tokens.upsert({ address: TOKEN, symbol: "TKN", name: "Test Token", decimals: 18, totalSupply: "1000", firstSeenBlock: 50 });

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
});
