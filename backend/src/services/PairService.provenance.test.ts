import { afterEach, describe, expect, it, vi } from "vitest";
import { Contracts, type PoolRegistration } from "../chain";
import { PairIndexer } from "../indexers/pairs/PairIndexer";
import { LiquidityIndexer } from "../indexers/liquidity/LiquidityIndexer";
import { LaunchSynthesizer } from "../launchpads/LaunchSynthesizer";
import { RpcCallError } from "../rpc/HttpChainClient";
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
  it("the SQLite factory fill touches only a V2 row with no factory and the same tokens", async () => {
    const h = harness();
    const v2: Pair = { ...original, version: "v2", feeTier: 3000, sqrtPriceX96: null, factory: "" };
    await h.repos.pairs.upsert({ ...original, factory: "" }); // a v3 row with no factory
    expect(await h.repos.pairs.fillMissingFactory(POOL, TOKEN0, TOKEN1, FACTORY)).toBe(false);
    const other = "0x9999999999999999999999999999999999999999";
    await h.repos.pairs.upsert({ ...v2, address: other });
    expect(await h.repos.pairs.fillMissingFactory(other, TOKEN0, ATTACKER, FACTORY)).toBe(false);
    expect(await h.repos.pairs.fillMissingFactory(other, TOKEN0, TOKEN1, FACTORY)).toBe(true);
    expect(await h.repos.pairs.fillMissingFactory(other, TOKEN0, TOKEN1, ATTACKER)).toBe(false); // already filled
    expect(await h.repos.pairs.get(other)).toEqual({ ...v2, address: other, factory: FACTORY });
    expect((await h.repos.pairs.get(POOL))?.factory).toBe("");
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
      factoriesFilled: 0,
      reasons: { "untrusted-factory": { total: 1, outcome: "stored", factories: { [ATTACKER]: 1 } } },
    });
    expect(h.service.takeProvenanceReport()).toBeNull();
    h.db.close();
  });
  it("stores a pool without factory() that no trusted registry names, but enforce drops it", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const h = harness({ factory: "", mode, registration: () => ({ status: "unregistered" }) });
      expect(Boolean(await h.service.ensure(POOL, 30, 40))).toBe(mode === "observe");
      // Each trusted factory is asked whether it registered the pool.
      expect(h.contracts.poolRegistration).toHaveBeenCalledWith(POOL, { ...state, factory: FACTORY });
      expect(h.service.takeProvenanceReport()?.reasons["no-factory"]).toEqual({
        total: 1, outcome: mode === "observe" ? "stored" : "dropped", factories: { none: 1 },
      });
      h.db.close();
    }
  });
  it("stores a pool whose untrusted factory has no registry getter, but enforce drops it unasked", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const h = harness({ factory: ATTACKER, mode, registration: () => ({ status: "unsupported" }) });
      expect(Boolean(await h.service.ensure(POOL, 30, 40))).toBe(mode === "observe");
      const report = h.service.takeProvenanceReport();
      if (mode === "observe") {
        expect(report?.reasons["registry-unsupported"]).toEqual({ total: 1, outcome: "stored", factories: { [ATTACKER]: 1 } });
      } else {
        expect(report?.reasons["untrusted-factory"]).toEqual({ total: 1, outcome: "dropped", factories: { [ATTACKER]: 1 } });
        expect(h.contracts.poolRegistration).not.toHaveBeenCalled();
      }
      h.db.close();
    }
  });
  it("counts a fully verified pool as verified", async () => {
    const h = harness();
    expect(await h.service.ensure(POOL, 30, 40)).toMatchObject({ factory: FACTORY });
    expect(h.service.takeProvenanceReport()).toEqual({
      mode: "observe", verified: 1, fromCreationLogs: 0, factoriesFilled: 0, reasons: {},
    });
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
    // Counted, so a pool lost this way shows up in the report the enforce decision is read from.
    expect(h.service.takeProvenanceReport()?.reasons["announcement-unverified"]).toEqual({
      total: 1, outcome: "dropped", factories: { [ATTACKER]: 1 },
    });
    // A revert on the lazy path is permanent; on the claim path it was never recorded.
    expect(await h.service.ensure(POOL, 31, 41)).toMatchObject({ factory: FACTORY });
    h.db.close();
  });
  it("inserts a pool that announced itself and answers no pool reads from its own log", async () => {
    const h = harness({ poolStateError: () => new Error("execution reverted") });
    const listener = vi.fn();
    h.service.setOnNewPair(listener);
    await new PairIndexer(h.service, h.logger).handleEvent(created(POOL, TOKEN1)); // emitted by the pool itself
    const stored = await h.repos.pairs.get(POOL);
    expect(stored).toMatchObject({ factory: POOL, token0: TOKEN0, token1: TOKEN1, version: "v2", reserve0: "0", createdBlock: 30 });
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ address: POOL, factory: POOL }), {
      txHash: "0xtx", block: 30, ts: 40,
    });
    expect(h.service.takeProvenanceReport()?.reasons["self-announced"]).toEqual({
      total: 1, outcome: "stored", factories: { [POOL]: 1 },
    });
    // Its swaps resolve to the stored row instead of to a permanent revert.
    expect(await h.service.ensure(POOL, 31, 41)).toMatchObject({ address: POOL, factory: POOL, token1: TOKEN1 });
    expect(h.contracts.getPoolState).toHaveBeenCalledTimes(1);
    h.db.close();

    const enforce = harness({ mode: "enforce", poolStateError: () => new Error("execution reverted") });
    await new PairIndexer(enforce.service, enforce.logger).handleEvent(created(POOL, TOKEN1));
    expect(await enforce.repos.pairs.get(POOL)).toBeUndefined();
    expect(enforce.contracts.getPoolState).not.toHaveBeenCalled();
    enforce.db.close();
  });
  it("lets a pool's own announcement outrank the revert its swaps hit first (its log replayed from a gap)", async () => {
    const h = harness({ poolStateError: () => new Error("execution reverted") });
    expect(await h.service.ensure(POOL, 50, 60)).toBeUndefined(); // blocked for good on the lazy path
    await new PairIndexer(h.service, h.logger).handleEvent(created(POOL, TOKEN1));
    expect(await h.repos.pairs.get(POOL)).toMatchObject({ factory: POOL, token1: TOKEN1 });
    expect(await h.service.ensure(POOL, 51, 61)).toMatchObject({ address: POOL });
    // Someone else's log about a blocked address still reads nothing.
    const other = harness({ poolStateError: () => new Error("execution reverted") });
    expect(await other.service.ensure(POOL, 50, 60)).toBeUndefined();
    await new PairIndexer(other.service, other.logger).handleEvent(created(ATTACKER, TOKEN1));
    expect(other.contracts.getPoolState).toHaveBeenCalledTimes(1);
    expect(await other.repos.pairs.get(POOL)).toBeUndefined();
    h.db.close();
    other.db.close();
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

const revert = () => {
  throw new RpcCallError("execution reverted", "CALL_EXCEPTION");
};
const word = (v: bigint | string) =>
  typeof v === "string" ? v.replace(/^0x/, "").padStart(64, "0") : v.toString(16).padStart(64, "0");
const SEL = {
  token0: "0x0dfe1681", token1: "0xd21220a7", factory: "0xc45a0155", getReserves: "0x0902f1ac",
  slot0: "0x3850c7bd", fee: "0xddca3f43", tickSpacing: "0xd0c93a7c", getPair: "0xe6a43905",
} as const;
/** The real Contracts over a selector-level chain: `answers[contract][selector]`, and a revert for everything else. */
function chainHarness(mode: PoolProvenanceMode, trusted: string[], answers: Record<string, Record<string, string>>) {
  const env = makeEnv();
  const client = { call: async (to: string, data: string) => answers[to.toLowerCase()]?.[data.slice(0, 10)] ?? revert() };
  const service = new PairService(env.repos.pairs, { ensure: async () => undefined } as never,
    new Contracts(client as never), env.logger, { trustedFactories: trusted, mode });
  return { ...env, service };
}

describe("a trusted factory's address is only ever stored on a pool that factory vouched for", () => {
  const TRUSTED_V3 = FACTORY; // answers getPool, so getPair reverts on it
  const PAD = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd"; // a V2-style pad factory: no getPool at all
  it("drops a pool naming a trusted factory that cannot be asked about it, in both modes and for good", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const { advance } = clock();
      const h = harness({ mode, registration: () => ({ status: "unsupported" }) });
      expect(await h.service.ensure(POOL, 30, 40)).toBeUndefined();
      advance(24 * 60 * 60_000);
      expect(await h.service.ensure(POOL, 31, 41)).toBeUndefined();
      expect(h.contracts.getPoolState).toHaveBeenCalledTimes(1);
      expect(await h.repos.pairs.get(POOL)).toBeUndefined();
      expect(h.service.takeProvenanceReport()?.reasons["trusted-unverifiable"]).toEqual({
        total: 1, outcome: "dropped", factories: { [FACTORY]: 1 },
      });
      h.db.close();
      vi.restoreAllMocks();
    }
  });
  it("refuses a V2-shaped counterfeit wearing a V3 factory's name, and a V3-shaped one wearing a pad's", async () => {
    const V2_FAKE = "0xc0ffee0000000000000000000000000000000001";
    const V3_FAKE = "0xc0ffee0000000000000000000000000000000002";
    const h = chainHarness("observe", [TRUSTED_V3, PAD], {
      [V2_FAKE]: {
        [SEL.token0]: "0x" + word(TOKEN0), [SEL.token1]: "0x" + word(TOKEN1), [SEL.factory]: "0x" + word(TRUSTED_V3),
        // The reserves its own Syncs would claim: no capital behind them.
        [SEL.getReserves]: "0x" + word(10n ** 27n) + word(45n * 10n ** 18n) + word(0n),
      },
      [V3_FAKE]: {
        [SEL.token0]: "0x" + word(TOKEN0), [SEL.token1]: "0x" + word(TOKEN1), [SEL.factory]: "0x" + word(PAD),
        [SEL.slot0]: "0x" + word(2n ** 96n) + word(0n).repeat(6), [SEL.fee]: "0x" + word(3000n),
        [SEL.tickSpacing]: "0x" + word(60n),
      },
    });
    expect(await h.service.ensure(V2_FAKE, 30, 40)).toBeUndefined();
    expect(await h.service.ensure(V3_FAKE, 30, 40)).toBeUndefined();
    expect(await h.repos.pairs.count()).toBe(0);
    expect(h.service.takeProvenanceReport()?.reasons["trusted-unverifiable"]).toEqual({
      total: 2, outcome: "dropped", factories: { [TRUSTED_V3]: 1, [PAD]: 1 },
    });
    h.db.close();
  });
});

describe("a pool without factory() is verified through the trusted registry that names it", () => {
  const PONS = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd";
  const OTHER = "0x7777777777777777777777777777777777777777";
  it("stores it in both modes, keeping its own empty answer, and asks each trusted factory in turn", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const h = harness({ factory: "", mode, trusted: [OTHER, FACTORY],
        registration: (call) => (call === 2 ? { status: "registered" } : { status: "other", registered: ATTACKER }) });
      expect(await h.service.ensure(POOL, 30, 40)).toMatchObject({ address: POOL, factory: "" });
      expect(h.contracts.poolRegistration).toHaveBeenNthCalledWith(1, POOL, { ...state, factory: OTHER });
      expect(h.contracts.poolRegistration).toHaveBeenNthCalledWith(2, POOL, { ...state, factory: FACTORY });
      expect(h.service.takeProvenanceReport()).toMatchObject({ verified: 1, reasons: {} });
      h.db.close();
    }
  });
  it("keeps a Pons pool found through its swaps under enforce, through the real registry lookups", async () => {
    // Pons pools revert on factory(); the Pons factory's getPair names them, a V3 factory's getPair reverts.
    const h = chainHarness("enforce", [FACTORY, PONS], {
      [POOL]: {
        [SEL.token0]: "0x" + word(TOKEN0), [SEL.token1]: "0x" + word(TOKEN1),
        [SEL.getReserves]: "0x" + word(10n ** 18n) + word(10n ** 27n) + word(0n),
      },
      [PONS]: { [SEL.getPair]: "0x" + word(POOL) },
    });
    expect(await h.service.ensure(POOL, 82_621_062, 1_791_391_285)).toMatchObject({ factory: "", version: "v2" });
    expect(await h.service.ensure(POOL, 82_621_100, 1_791_391_300)).toMatchObject({ address: POOL });
    h.db.close();
  });
});

describe("a trusted factory's own PairCreated fills in a stored pool's missing factory", () => {
  const PONS = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd";
  /** A Pons pool first found through its swaps, stored with no factory, while its PairCreated sat in a gap. */
  async function lazilyStored(trusted = [FACTORY]) {
    const h = harness({ factory: "", trusted, registration: () => ({ status: "registered" }) });
    const listener = vi.fn();
    h.service.setOnNewPair(listener);
    expect(await h.service.ensure(POOL, 50, 60, { txHash: "0xswap", block: 50, ts: 60 })).toMatchObject({ factory: "" });
    h.service.takeProvenanceReport();
    return { ...h, listener };
  }
  it("fills it, announces the pool with the creation log's context, and a replay changes nothing", async () => {
    const h = await lazilyStored();
    const ctx = { txHash: "0xcreate", block: 30, ts: 40 };
    const filled = await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40, ctx);
    expect(filled).toMatchObject({ address: POOL, factory: FACTORY, createdBlock: 50 });
    expect(await h.repos.pairs.get(POOL)).toMatchObject({ factory: FACTORY, token0: TOKEN0, token1: TOKEN1, version: "v2" });
    expect(h.listener).toHaveBeenLastCalledWith(filled, ctx);
    expect(h.service.takeProvenanceReport()).toMatchObject({ factoriesFilled: 1, reasons: {} });
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40, ctx)).toMatchObject({ factory: FACTORY });
    expect(h.listener).toHaveBeenCalledTimes(2); // the lazy store, then the fill
    expect(h.contracts.getPoolState).toHaveBeenCalledTimes(1);
    h.db.close();
  });
  it("is filled only by a trusted emitter's log with the same tokens, and only on a V2 row", async () => {
    const h = await lazilyStored();
    expect(await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, ATTACKER, 30, 40)).toBeUndefined();
    expect(await h.service.createFromEvent(POOL, TOKEN0, ATTACKER, FACTORY, 30, 40)).toBeUndefined();
    expect((await h.repos.pairs.get(POOL))?.factory).toBe("");
    expect(h.service.takeProvenanceReport()?.reasons["identity-conflict"]?.total).toBe(2);
    h.db.close();

    const v3 = harness();
    await v3.repos.pairs.upsert({ ...original, factory: "" });
    expect(await v3.service.createFromEvent(POOL, TOKEN0, TOKEN1, FACTORY, 30, 40)).toBeUndefined();
    expect((await v3.repos.pairs.get(POOL))?.factory).toBe("");
    v3.db.close();
  });
  it("synthesizes the Pons launch from the creation transaction, not from the swap that revealed the pool", async () => {
    const h = await lazilyStored([PONS]);
    // TOKEN0 plays WETH here, so TOKEN1 is the launched token.
    const synth = new LaunchSynthesizer(h.repos.launches, undefined, {} as never,
      { wrappedNative: TOKEN0, disabled: false }, h.logger);
    h.service.setOnNewPair((pair, ctx) => synth.onPairDiscovered(pair, ctx));
    await h.service.createFromEvent(POOL, TOKEN0, TOKEN1, PONS, 30, 40, { txHash: "0xcreate", block: 30, ts: 40 });
    await synth.whenIdle();
    expect(await h.repos.launches.get(TOKEN1)).toMatchObject({ pool: POOL, factory: PONS, block: 30, txHash: "0xcreate" });
    h.db.close();
  });
});

describe("an untrusted factory's zero-address answer does not cost the pool under observe", () => {
  it("stores the pool as untrusted with no cooldown (a trusted factory's zero is retried, above)", async () => {
    const h = harness({ factory: ATTACKER, registration: () => ({ status: "unregistered" }) });
    expect(await h.service.ensure(POOL, 30, 40)).toMatchObject({ address: POOL, factory: ATTACKER });
    expect(h.service.takeProvenanceReport()?.reasons).toEqual({
      "untrusted-factory": { total: 1, outcome: "stored", factories: { [ATTACKER]: 1 } },
    });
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
