import { afterEach, describe, expect, it, vi } from "vitest";
import type { PoolRegistration } from "../chain";
import { PairIndexer } from "../indexers/pairs/PairIndexer";
import { LiquidityIndexer } from "../indexers/liquidity/LiquidityIndexer";
import { makeEnv } from "../test/kit";
import type { DecodedEvent, Pair, PoolProvenanceMode } from "../types";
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
const T0 = 1_700_000_000_000;
function harness(options: {
  trusted?: string[];
  registered?: boolean;
  factory?: string;
  mode?: PoolProvenanceMode;
  /** Scripted registry answer per call (1-based); overrides `registered`. */
  registration?: (call: number) => PoolRegistration;
  /** Scripted getPoolState failure per call (1-based). */
  poolStateError?: (call: number) => Error | undefined;
} = {}) {
  const env = makeEnv();
  const metadata = { ensure: vi.fn(async () => undefined) };
  let stateCalls = 0;
  let registryCalls = 0;
  const contracts = {
    getPoolState: vi.fn(async () => {
      const err = options.poolStateError?.(++stateCalls);
      if (err) throw err;
      return { ...state, factory: options.factory ?? FACTORY };
    }),
    poolRegistration: vi.fn(async (): Promise<PoolRegistration> => {
      registryCalls += 1;
      if (options.registration) return options.registration(registryCalls);
      return options.registered ?? true ? { status: "registered" } : { status: "other", registered: FACTORY };
    }),
  };
  const service = new PairService(env.repos.pairs, metadata as never, contracts as never,
    env.logger, { trustedFactories: options.trusted ?? [FACTORY], mode: options.mode ?? "observe" });
  return { ...env, service, contracts, metadata };
}
function created(contract: string, token1 = ATTACKER): DecodedEvent {
  return { abi: "UniswapV2Factory", signature: "PairCreated", blockHash: "0xblock", event: "PairCreated", contract, block: 30, ts: 40,
    txHash: "0xtx", logIndex: 0, args: { pair: POOL, token0: TOKEN0, token1 } };
}
function clock() {
  let now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return { advance: (ms: number) => (now += ms) };
}
afterEach(() => {
  vi.restoreAllMocks();
});
describe("pool provenance and immutable identity", () => {
  it("drops anonymous PairCreated before any lookup, write or metadata call (enforce)", async () => {
    const h = harness({ mode: "enforce" });
    await new PairIndexer(h.service, h.logger).handleEvent(created(ATTACKER));
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    expect(h.contracts.getPoolState).not.toHaveBeenCalled();
    expect(h.metadata.ensure).not.toHaveBeenCalled();
    expect(h.service.takeProvenanceReport()?.reasons["untrusted-emitter"]).toEqual({
      total: 1, outcome: "dropped", factories: { [ATTACKER]: 1 },
    });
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
  it("rejects lazy Sync discovery from an untrusted factory (enforce)", async () => {
    const h = harness({ factory: ATTACKER, mode: "enforce" });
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
  it("inserts a trusted factory's PairCreated with no pool RPC, once, and a replay neither rewrites nor re-notifies", async () => {
    const h = harness();
    const listener = vi.fn();
    h.service.setOnNewPair(listener);
    const pair = await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40, { txHash: "0xtx", block: 30, ts: 40 });
    expect(pair).toMatchObject({ address: POOL, token0: TOKEN0, token1: TOKEN1, factory: FACTORY, version: "v2",
      feeTier: 3000, createdBlock: 30, reserve0: "0", reserve1: "0" });
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 31, 41)).toEqual(pair);
    expect(h.contracts.getPoolState).not.toHaveBeenCalled();
    expect(h.contracts.poolRegistration).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(pair, { txHash: "0xtx", block: 30, ts: 40 });
    expect((await h.repos.pairs.get(POOL))?.createdBlock).toBe(30);
    expect(h.service.takeProvenanceReport()).toMatchObject({ fromCreationLogs: 1, verified: 0, reasons: {} });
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
  it("an empty factory allowlist disables new discovery (enforce)", async () => {
    const h = harness({ trusted: [], mode: "enforce" });
    expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined();
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40)).toBeUndefined();
    expect(await h.repos.pairs.count()).toBe(0);
    h.db.close();
  });
});

describe("observe mode stores what it cannot verify, and counts it", () => {
  it("stores a pool from an untrusted factory and counts what enforce would have dropped", async () => {
    const h = harness({ factory: ATTACKER });
    const pair = await h.service.ensure(POOL, 30, 40);
    expect(pair).toMatchObject({ address: POOL, factory: ATTACKER, version: "v2" });
    // The registry is still asked: "registered there" separates an untrusted
    // factory from a counterfeit that its own factory disowns.
    expect(h.contracts.poolRegistration).toHaveBeenCalledTimes(1);
    expect(h.service.takeProvenanceReport()).toEqual({
      mode: "observe",
      verified: 0,
      fromCreationLogs: 0,
      reasons: { "untrusted-factory": { total: 1, outcome: "stored", factories: { [ATTACKER]: 1 } } },
    });
    expect(h.service.takeProvenanceReport()).toBeNull();
    h.db.close();
  });
  it("stores a pool without factory() or without a registry getter, but enforce drops both", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const noFactory = harness({ factory: "", mode });
      expect(Boolean(await noFactory.service.ensure(POOL, 30, 40))).toBe(mode === "observe");
      expect(noFactory.contracts.poolRegistration).not.toHaveBeenCalled();
      expect(noFactory.service.takeProvenanceReport()?.reasons["no-factory"]).toEqual({
        total: 1, outcome: mode === "observe" ? "stored" : "dropped", factories: { none: 1 },
      });
      noFactory.db.close();

      const unsupported = harness({ mode, registration: () => ({ status: "unsupported" }) });
      expect(Boolean(await unsupported.service.ensure(POOL, 30, 40))).toBe(mode === "observe");
      expect(unsupported.service.takeProvenanceReport()?.reasons["registry-unsupported"]).toEqual({
        total: 1, outcome: mode === "observe" ? "stored" : "dropped", factories: { [FACTORY]: 1 },
      });
      unsupported.db.close();
    }
  });
  it("counts a fully verified pool as verified", async () => {
    const h = harness();
    expect(await h.service.ensure(POOL, 30, 40)).toMatchObject({ factory: FACTORY });
    expect(h.service.takeProvenanceReport()).toEqual({ mode: "observe", verified: 1, fromCreationLogs: 0, reasons: {} });
    h.db.close();
  });
  it("drops a counterfeit its claimed factory disowns in observe mode too, for good", async () => {
    const { advance } = clock();
    const h = harness({ registered: false });
    expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined();
    advance(24 * 60 * 60_000);
    expect(await h.service.ensure(POOL, 31, 41)).toBeUndefined();
    expect(h.contracts.getPoolState).toHaveBeenCalledTimes(1);
    expect(h.service.takeProvenanceReport()?.reasons["registry-mismatch"]).toEqual({
      total: 1, outcome: "dropped", factories: { [FACTORY]: 1 },
    });
    h.db.close();
  });
  it("retries a zero-address registration after the cooldown, then stores the pool", async () => {
    const { advance } = clock();
    const h = harness({ registration: (call) => (call === 1 ? { status: "unregistered" } : { status: "registered" }) });
    expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined();
    expect(await h.service.ensure(POOL, 31, 41)).toBeUndefined(); // inside the cooldown: no re-read
    expect(h.contracts.getPoolState).toHaveBeenCalledTimes(1);
    advance(31_000);
    expect(await h.service.ensure(POOL, 32, 42)).toMatchObject({ address: POOL, factory: FACTORY });
    expect(h.service.takeProvenanceReport()).toMatchObject({
      verified: 1,
      reasons: { "registry-zero": { total: 1, outcome: "retried", factories: { [FACTORY]: 1 } } },
    });
    h.db.close();
  });
});

describe("a PairCreated from an untrusted emitter is only a claim the pool must bear out (observe)", () => {
  it("stores the pool when its own answers match the log, with the log's creation context", async () => {
    const h = harness({ factory: ATTACKER, trusted: [FACTORY] });
    const listener = vi.fn();
    h.service.setOnNewPair(listener);
    await new PairIndexer(h.service, h.logger).handleEvent(created(ATTACKER, TOKEN1));
    expect(await h.repos.pairs.get(POOL)).toMatchObject({ factory: ATTACKER, token0: TOKEN0, token1: TOKEN1, reserve0: "10" });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ address: POOL }), { txHash: "0xtx", block: 30, ts: 40 });
    expect(h.service.takeProvenanceReport()?.reasons["untrusted-factory"]?.outcome).toBe("stored");
    h.db.close();
  });
  it("drops a log that names someone else's pool, and leaves that pool discoverable on its own merits", async () => {
    const h = harness(); // the pool's factory() is the trusted FACTORY, not the emitter
    await new PairIndexer(h.service, h.logger).handleEvent(created(ATTACKER, TOKEN1));
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    expect(h.contracts.poolRegistration).not.toHaveBeenCalled();
    expect(h.metadata.ensure).not.toHaveBeenCalled();
    expect(h.service.takeProvenanceReport()?.reasons["announcement-mismatch"]).toEqual({
      total: 1, outcome: "dropped", factories: { [ATTACKER]: 1 },
    });
    // Nothing was recorded against the address: its own first swap resolves it.
    expect(await h.service.ensure(POOL, 31, 41)).toMatchObject({ factory: FACTORY, token1: TOKEN1 });
    h.db.close();
  });
  it("drops a log whose tokens the pool contradicts", async () => {
    const h = harness({ factory: ATTACKER });
    await new PairIndexer(h.service, h.logger).handleEvent(created(ATTACKER)); // logs token1 = ATTACKER
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    expect(h.service.takeProvenanceReport()?.reasons["announcement-mismatch"]?.total).toBe(1);
    h.db.close();
  });
  it("does not let a log about an address with no pool yet block the pool deployed there later", async () => {
    const h = harness({ poolStateError: (call) => (call === 1 ? new Error("execution reverted") : undefined) });
    await new PairIndexer(h.service, h.logger).handleEvent(created(ATTACKER, TOKEN1));
    expect(await h.repos.pairs.get(POOL)).toBeUndefined();
    // A revert on the lazy path is permanent; on the claim path it was never recorded.
    expect(await h.service.ensure(POOL, 31, 41)).toMatchObject({ factory: FACTORY });
    h.db.close();
  });
  it("never lets a log rewrite a stored pool, and keeps quiet about untrusted emitters", async () => {
    const h = harness();
    await h.repos.pairs.upsert(original);
    const warn = vi.spyOn(h.logger, "warn");
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, ATTACKER, 30, 40)).toBeUndefined();
    expect(await h.repos.pairs.get(POOL)).toEqual(original);
    expect(h.contracts.getPoolState).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(h.service.takeProvenanceReport()?.reasons["identity-conflict"]).toEqual({
      total: 1, outcome: "dropped", factories: { [ATTACKER]: 1 },
    });
    h.db.close();
  });
  it("lets a trusted factory's own log register a pool whose lazy resolution had failed", async () => {
    const h = harness({ poolStateError: () => new Error("execution reverted") });
    expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined(); // reverted: blocked for good
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 31, 41)).toMatchObject({ factory: FACTORY });
    expect(await h.service.ensure(POOL, 32, 42)).toMatchObject({ address: POOL });
    h.db.close();
  });
});

describe("provenance counters and the failure map stay bounded", () => {
  it("keeps at most 64 factories per reason, folds the rest into other, and prints the top 8", async () => {
    const env = makeEnv();
    const factories = Array.from({ length: 70 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
    let call = 0;
    const service = new PairService(env.repos.pairs, { ensure: async () => undefined } as never, {
      getPoolState: async () => ({ ...state, factory: factories[call++] }),
      poolRegistration: async () => ({ status: "registered" }),
    } as never, env.logger, { trustedFactories: [], mode: "observe" });
    for (let i = 0; i < factories.length; i++) {
      await service.ensure(`0x${(0xa000 + i).toString(16).padStart(40, "0")}`, 1, 1);
    }
    const reason = service.takeProvenanceReport()?.reasons["untrusted-factory"];
    expect(reason?.total).toBe(70);
    expect(Object.keys(reason?.factories ?? {})).toHaveLength(8);
    expect(reason?.factories.other).toBe(6); // 70 - 64 folded, the largest bucket
    env.db.close();
  });
  it("forgets the coldest failure past 50,000 entries, so the map cannot grow without bound", async () => {
    const calls = new Map<string, number>();
    const service = new PairService(
      { get: async () => undefined, upsert: async () => {} } as never,
      { ensure: async () => undefined } as never,
      {
        getPoolState: async (address: string) => {
          calls.set(address, (calls.get(address) ?? 0) + 1);
          throw new Error("execution reverted");
        },
      } as never,
      makeEnv().logger,
      { trustedFactories: [FACTORY], mode: "observe" },
    );
    const address = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
    for (let i = 1; i <= 50_001; i++) await service.ensure(address(i), 1, 1);
    await service.ensure(address(2), 1, 1); // still remembered: not re-read
    await service.ensure(address(1), 1, 1); // evicted as the coldest: read again
    expect(calls.get(address(2))).toBe(1);
    expect(calls.get(address(1))).toBe(2);
  });
});

describe("a replayed v4 Initialize never rewrites the stored pool", () => {
  const ID = "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
  const KEY = ID.slice(0, 42);
  const HOOKS = "0x6666666666666666666666666666666666666666";
  const init = (over: Partial<{ token0: string; token1: string; hooks: string }> = {}) => ({
    poolId: ID, token0: TOKEN0, token1: TOKEN1, hooks: HOOKS, feeTier: 3000,
    sqrtPriceX96: "79228162514264337593543950336", block: 50, ts: 60,
    ctx: { txHash: "0xinit", block: 50, ts: 60 }, ...over,
  });
  function v4Harness() {
    const env = makeEnv();
    const metadata = { ensure: vi.fn(async () => undefined) };
    const upsert = vi.spyOn(env.repos.pairs, "upsert");
    const service = new PairService(env.repos.pairs, metadata as never, {} as never, env.logger,
      { trustedFactories: [], mode: "observe" });
    const listener = vi.fn();
    service.setOnNewPair(listener);
    return { ...env, service, metadata, upsert, listener };
  }
  it("returns the stored row on an identical replay with no write, metadata read or notification", async () => {
    const h = v4Harness();
    const first = await h.service.createFromV4Initialize(init());
    await h.repos.pairs.updateReserves(KEY, "5", "6", 70, 80); // live state since the Initialize
    const stored = await h.repos.pairs.get(KEY);
    h.upsert.mockClear();
    h.metadata.ensure.mockClear();
    const fresh = new PairService(h.repos.pairs, h.metadata as never, {} as never, h.logger,
      { trustedFactories: [], mode: "observe" });
    fresh.setOnNewPair(h.listener);
    expect(await fresh.createFromV4Initialize(init())).toEqual(stored);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.metadata.ensure).not.toHaveBeenCalled();
    expect(h.listener).toHaveBeenCalledTimes(1); // the first insert only
    expect(first.poolId).toBe(ID);
    h.db.close();
  });
  it("refuses a replay with other hooks or tokens and keeps the stored identity", async () => {
    const h = v4Harness();
    const first = await h.service.createFromV4Initialize(init());
    h.upsert.mockClear();
    expect(await h.service.createFromV4Initialize(init({ hooks: ATTACKER }))).toEqual(first);
    expect(await h.service.createFromV4Initialize(init({ token1: ATTACKER }))).toEqual(first);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(await h.repos.pairs.get(KEY)).toMatchObject({ factory: HOOKS, token1: TOKEN1, version: "v4" });
    h.db.close();
  });
  it("refuses to turn a non-v4 row at the synthetic address into a v4 pool", async () => {
    const h = v4Harness();
    const v2: Pair = { ...original, address: KEY, version: "v2", feeTier: 3000, sqrtPriceX96: null };
    await h.repos.pairs.upsert(v2);
    h.upsert.mockClear();
    expect(await h.service.createFromV4Initialize(init())).toEqual(v2);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.listener).not.toHaveBeenCalled();
    h.db.close();
  });
});
