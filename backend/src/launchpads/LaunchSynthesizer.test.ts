import { describe, expect, it } from "vitest";

import type { ITransactionRepository } from "../database/repositories/explorer";
import type { IChainClient } from "../interfaces";
import { NoopLogger, makeEnv } from "../test/kit";
import { PairService, type PairDiscoveryContext } from "../services/PairService";
import type { Launch, Pair } from "../types";
import { LaunchSynthesizer } from "./LaunchSynthesizer";

/**
 * The synthesis seam: a token/WETH pool from a registry pool factory becomes a
 * `launches` row (instant-pool pads never emit TokenLaunched), while pools from
 * generic factories, non-WETH pools, and tokens that already have an
 * event-origin row produce/change nothing. Runs over the real SQLite adapter so
 * the ON CONFLICT DO NOTHING semantics are the production ones.
 */

const WETH = "0x000000000000000000000000000000000000beef";
const TOKEN = "0x00000000000000000000000000000000000000aa";
const POOL = "0x0000000000000000000000000000000000000a0a";
const PONS_FACTORY = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd";
const GENERIC_FACTORY = "0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f";
const TX = "0x00000000000000000000000000000000000000000000000000000000000000tx";
const DEPLOYER = "0x00000000000000000000000000000000000000dd";

const CTX: PairDiscoveryContext = { txHash: TX, block: 100, ts: 1_700_000_000 };

function pair(over: Partial<Pair> = {}): Pair {
  return {
    address: POOL,
    token0: WETH,
    token1: TOKEN,
    factory: PONS_FACTORY,
    createdBlock: 100,
    reserve0: "0",
    reserve1: "0",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 100,
    lastTs: 1_700_000_000,
    ...over,
  };
}

function txRepo(from: string | undefined, opts?: { throws?: boolean }): ITransactionRepository {
  return {
    get: async (hash: string) => {
      if (opts?.throws) throw new Error("explorer store unreachable");
      return from ? ({ hash, from } as never) : undefined;
    },
  } as unknown as ITransactionRepository;
}

function client(sender: string | null, opts?: { throws?: boolean }): IChainClient {
  return {
    getBlockNumber: async () => 0,
    getLogs: async () => [],
    getBlockTimestamp: async () => 0,
    call: async () => "0x",
    getBalance: async () => 0n,
    getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
    getTransactionSender: async () => {
      if (opts?.throws) throw new Error("RPC down");
      return sender;
    },
  };
}

function makeSynth(opts?: {
  txFrom?: string;
  txRepoThrows?: boolean;
  rpcSender?: string | null;
  rpcThrows?: boolean;
  disabled?: boolean;
  noTxRepo?: boolean;
}) {
  const { repos } = makeEnv();
  const synth = new LaunchSynthesizer(
    repos.launches,
    opts?.noTxRepo ? undefined : txRepo(opts?.txFrom, { throws: opts?.txRepoThrows }),
    client(opts?.rpcSender ?? null, { throws: opts?.rpcThrows }),
    { wrappedNative: WETH, disabled: opts?.disabled ?? false },
    new NoopLogger(),
  );
  return { repos, synth };
}

describe("LaunchSynthesizer (direct)", () => {
  it("synthesizes a launch for a registry-factory token/WETH pool (WETH = token0)", async () => {
    const { repos, synth } = makeSynth({ txFrom: DEPLOYER });

    synth.onPairDiscovered(pair(), CTX);
    await synth.whenIdle();

    const row = await repos.launches.get(TOKEN);
    expect(row).toBeDefined();
    expect(row?.token).toBe(TOKEN); // the NON-WETH side
    expect(row?.pool).toBe(POOL);
    expect(row?.pairToken).toBe(WETH);
    expect(row?.factory).toBe(PONS_FACTORY); // POOL factory, not an event factory
    expect(row?.deployer).toBe(DEPLOYER);
    expect(row?.txHash).toBe(TX);
    expect(row?.block).toBe(CTX.block);
    expect(row?.ts).toBe(CTX.ts);
    expect(row?.initialBuyAmount).toBe("0");
  });

  it("picks the token side correctly when WETH is token1", async () => {
    const { repos, synth } = makeSynth({ txFrom: DEPLOYER });

    synth.onPairDiscovered(pair({ token0: TOKEN, token1: WETH }), CTX);
    await synth.whenIdle();

    expect((await repos.launches.get(TOKEN))?.token).toBe(TOKEN);
  });

  it("ignores pools from non-registry factories", async () => {
    const { repos, synth } = makeSynth({ txFrom: DEPLOYER });

    synth.onPairDiscovered(pair({ factory: GENERIC_FACTORY }), CTX);
    await synth.whenIdle();

    expect(await repos.launches.count()).toBe(0);
  });

  it("ignores registry-factory pools that are not token-vs-WETH", async () => {
    const { repos, synth } = makeSynth({ txFrom: DEPLOYER });

    const other = "0x00000000000000000000000000000000000000bb";
    synth.onPairDiscovered(pair({ token0: TOKEN, token1: other }), CTX);
    await synth.whenIdle();

    expect(await repos.launches.count()).toBe(0);
  });

  it("never clobbers a TokenLaunched-origin row for the same token", async () => {
    const { repos, synth } = makeSynth({ txFrom: DEPLOYER });
    const eventOrigin: Launch = {
      token: TOKEN,
      deployer: "0x0000000000000000000000000000000000000e0e",
      pool: "0x0000000000000000000000000000000000000f0f",
      pairToken: WETH,
      factory: "0x52453b4289a6c3a70bb8b4682bcd3d8731267e28",
      block: 50,
      ts: 1_600_000_000,
      txHash: "0xevent",
      initialBuyAmount: "12345",
    };
    await repos.launches.upsert(eventOrigin);

    synth.onPairDiscovered(pair(), CTX);
    await synth.whenIdle();

    // ON CONFLICT DO NOTHING: the richer event row survives untouched.
    const stored = await repos.launches.get(TOKEN);
    expect(stored).toMatchObject(eventOrigin);
    expect(await repos.launches.count()).toBe(1);
    // The detection receipt was stamped by the FIRST write and the synthesized
    // pass must not have moved it (see services/launchReceipts.ts).
    expect(stored?.firstSeenMs).toBeTypeOf("number");
    const again = await repos.launches.get(TOKEN);
    expect(again?.firstSeenMs).toBe(stored?.firstSeenMs);
  });

  it("falls back to RPC when the explorer store has no row, and to '' when both fail", async () => {
    const viaRpc = makeSynth({ noTxRepo: true, rpcSender: DEPLOYER });
    viaRpc.synth.onPairDiscovered(pair(), CTX);
    await viaRpc.synth.whenIdle();
    expect((await viaRpc.repos.launches.get(TOKEN))?.deployer).toBe(DEPLOYER);

    const allFail = makeSynth({ txRepoThrows: true, rpcThrows: true });
    allFail.synth.onPairDiscovered(pair(), CTX);
    await allFail.synth.whenIdle();
    // Failure-tolerant: the launch still lands, deployer degrades to "".
    expect((await allFail.repos.launches.get(TOKEN))?.deployer).toBe("");
  });

  it("does nothing when the LAUNCHPAD_SYNTH_DISABLED kill switch is on", async () => {
    const { repos, synth } = makeSynth({ txFrom: DEPLOYER, disabled: true });

    synth.onPairDiscovered(pair(), CTX);
    await synth.whenIdle();

    expect(await repos.launches.count()).toBe(0);
  });
});

describe("PairService discovery seam -> LaunchSynthesizer (integration)", () => {
  function makeSeam(factory: string) {
    const { repos } = makeEnv();
    const logger = new NoopLogger();
    const synth = new LaunchSynthesizer(
      repos.launches,
      txRepo(DEPLOYER),
      client(null),
      { wrappedNative: WETH, disabled: false },
      logger,
    );
    const pairService = new PairService(
      repos.pairs,
      { ensure: async () => {} } as never,
      {
        getPoolState: async () => ({
          version: "v2",
          token0: WETH,
          token1: TOKEN,
          factory,
          reserve0: 0n,
          reserve1: 0n,
          sqrtPriceX96: null,
          feeTier: 3000,
        }),
        poolRegistration: async () => ({ status: "registered" }),
      } as never,
      logger,
      { trustedFactories: [factory], mode: "observe" },
    );
    pairService.setOnNewPair((p, ctx) => synth.onPairDiscovered(p, ctx));
    return { repos, pairService, synth };
  }

  it("createFromEvent (PairCreated) on a pad factory synthesizes the launch", async () => {
    const { repos, pairService, synth } = makeSeam(PONS_FACTORY);

    await pairService.createFromEvent(POOL, WETH, TOKEN, PONS_FACTORY, 100, 1_700_000_000, CTX);
    await synth.whenIdle();

    const row = await repos.launches.get(TOKEN);
    expect(row?.pool).toBe(POOL);
    expect(row?.factory).toBe(PONS_FACTORY);
    expect(row?.deployer).toBe(DEPLOYER);
    expect(row?.txHash).toBe(TX);
  });

  it("re-dispatched PairCreated for a known pair does not re-notify (still one row)", async () => {
    const { repos, pairService, synth } = makeSeam(PONS_FACTORY);

    await pairService.createFromEvent(POOL, WETH, TOKEN, PONS_FACTORY, 100, 1_700_000_000, CTX);
    await synth.whenIdle();
    await pairService.createFromEvent(POOL, WETH, TOKEN, PONS_FACTORY, 100, 1_700_000_000, CTX);
    await synth.whenIdle();

    expect(await repos.launches.count()).toBe(1);
  });

  it("lazy discovery (ensure + ctx) synthesizes for pad pools born via V3 mint", async () => {
    const { repos, pairService, synth } = makeSeam(PONS_FACTORY);

    await pairService.ensure(POOL, 100, 1_700_000_000, CTX);
    await synth.whenIdle();

    const row = await repos.launches.get(TOKEN);
    expect(row?.pool).toBe(POOL);
    expect(row?.txHash).toBe(TX);
  });

  it("createFromEvent on a generic DEX factory synthesizes nothing", async () => {
    const { repos, pairService, synth } = makeSeam(GENERIC_FACTORY);

    await pairService.createFromEvent(POOL, WETH, TOKEN, GENERIC_FACTORY, 100, 1_700_000_000, CTX);
    await synth.whenIdle();

    expect(await repos.launches.count()).toBe(0);
  });
});
