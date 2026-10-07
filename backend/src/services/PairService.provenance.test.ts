import { describe, expect, it, vi } from "vitest";
import { PairIndexer } from "../indexers/pairs/PairIndexer";
import { LiquidityIndexer } from "../indexers/liquidity/LiquidityIndexer";
import { makeEnv } from "../test/kit";
import type { DecodedEvent, Pair } from "../types";
import { PairService } from "./PairService";
const POOL = "0x1111111111111111111111111111111111111111";
const FACTORY = "0x2222222222222222222222222222222222222222";
const ATTACKER = "0x3333333333333333333333333333333333333333";
const TOKEN0 = "0x4444444444444444444444444444444444444444";
const TOKEN1 = "0x5555555555555555555555555555555555555555";
const state = { version: "v2" as const, token0: TOKEN0, token1: TOKEN1,
  factory: FACTORY, reserve0: 10n, reserve1: 20n, sqrtPriceX96: null, feeTier: 3000 };
const original: Pair = { ...state, address: POOL, createdBlock: 1, reserve0: "10", reserve1: "20",
  lastBlock: 10, lastTs: 20, version: "v3", sqrtPriceX96: "123", feeTier: 500, poolId: null };
function harness(options: { trusted?: string[]; registered?: boolean; factory?: string } = {}) {
  const env = makeEnv();
  const metadata = { ensure: vi.fn(async () => undefined) };
  const contracts = { getPoolState: vi.fn(async () => ({ ...state, factory: options.factory ?? FACTORY })),
    poolRegistration: vi.fn(async () => (options.registered ?? true ? { status: "registered" } : { status: "other", registered: FACTORY })) };
  const service = new PairService(env.repos.pairs, metadata as never, contracts as never,
    env.logger, options.trusted ?? [FACTORY]);
  return { ...env, service, contracts, metadata };
}
function created(contract: string): DecodedEvent {
  return { abi: "UniswapV2Factory", signature: "PairCreated", blockHash: "0xblock", event: "PairCreated", contract, block: 30, ts: 40,
    txHash: "0xtx", logIndex: 0, args: { pair: POOL, token0: TOKEN0, token1: ATTACKER } };
}
describe("pool provenance and immutable identity", () => {
  it("drops anonymous PairCreated before any lookup, write or metadata call", async () => {
    const h = harness();
    await new PairIndexer(h.service, h.logger).handleEvent(created(ATTACKER));
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    expect(h.contracts.getPoolState).not.toHaveBeenCalled();
    expect(h.metadata.ensure).not.toHaveBeenCalled();
    h.db.close();
  });
  it("cannot relabel an existing v3 pool or reset its reserves/age", async () => {
    const h = harness();
    await h.repos.pairs.upsert(original);
    expect(await h.service.createFromEvent(POOL, TOKEN0, ATTACKER, FACTORY, 30, 40)).toBeUndefined();
    expect(await h.repos.pairs.get(POOL)).toEqual(original);
    expect(await h.service.ensure(POOL, 31, 41)).toEqual(original);
    h.db.close();
  });
  it("rejects lazy Sync discovery from an untrusted factory", async () => {
    const h = harness({ factory: ATTACKER });
    const handler = new LiquidityIndexer(h.service, h.repos.pairs, h.logger);
    await handler.handleEvent({ ...created(POOL), event: "Sync", args: { reserve0: "999", reserve1: "999" } });
    await handler.flush();
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    expect(h.contracts.poolRegistration).not.toHaveBeenCalled();
    expect(h.metadata.ensure).not.toHaveBeenCalled();
    h.db.close();
  });
  it("rejects a counterfeit that claims a trusted factory but is not registered there", async () => {
    const h = harness({ registered: false });
    expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined();
    expect(h.contracts.poolRegistration).toHaveBeenCalledWith(POOL, state);
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    expect(h.metadata.ensure).not.toHaveBeenCalled();
    h.db.close();
  });
  it("persists verified composition once and does not replay creation over current state", async () => {
    const h = harness();
    const listener = vi.fn();
    h.service.setOnNewPair(listener);
    const pair = await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40);
    expect(pair).toMatchObject({ ...state, reserve0: "10", reserve1: "20" });
    await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40);
    expect(h.contracts.getPoolState).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    h.db.close();
  });
  it("ordinary SQLite upserts preserve identity if a caller bypasses the service", async () => {
    const h = harness();
    await h.repos.pairs.upsert(original);
    await h.repos.pairs.upsert({ ...original, token1: ATTACKER, version: "v2", factory: ATTACKER,
      feeTier: 3000, createdBlock: 999, reserve0: "999" });
    expect(await h.repos.pairs.get(POOL)).toEqual(original);
    h.db.close();
  });
  it("an empty factory allowlist disables new discovery", async () => {
    const h = harness({ trusted: [] });
    expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined();
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40)).toBeUndefined();
    expect(await h.repos.pairs.count()).toBe(0);
    h.db.close();
  });
});
