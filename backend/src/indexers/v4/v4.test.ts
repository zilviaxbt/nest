import { describe, expect, it, vi } from "vitest";

import { AbiRegistry } from "../../indexer/decoders/AbiRegistry";
import {
  UNISWAP_V4_POOL_MANAGER_ABI,
  V4_DYNAMIC_FEE_FLAG,
  V4_INITIALIZE_TOPIC,
  V4_MODIFY_LIQUIDITY_TOPIC,
  V4_SWAP_TOPIC,
} from "../../indexer/abis/uniswapV4PoolManager";
import {
  POOLS_TRADE_LAUNCHPAD_ABI,
  POOLS_TRADE_TOKEN_LAUNCHED_TOPIC,
} from "../../indexer/abis/poolsTradeLaunchpad";
import type { DecodedEvent, Launch } from "../../types";
import { PoolsTradeLaunchIndexer } from "./PoolsTradeLaunchIndexer";
import { V4PoolIndexer } from "./V4PoolIndexer";
import {
  normalizeV4Currency,
  v4Amounts,
  v4FeeTier,
  v4SyntheticAddress,
  v4VirtualReserves,
} from "./v4Identity";

class NoopLogger {
  public debug(): void {}
  public info(): void {}
  public warn(): void {}
  public error(): void {}
  public child(): NoopLogger {
    return this;
  }
}

const MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const POOL_ID = "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

describe("v4 ABI registration", () => {
  it("yields exactly the topic0 hashes verified against the deployed manager", () => {
    const registry = new AbiRegistry(new NoopLogger() as never);
    registry.register("UniswapV4PoolManager", UNISWAP_V4_POOL_MANAGER_ABI);
    // A fragment typo (wrong type, reordered arg) changes the hash — these
    // constants came from the box's stored-logs census, so they are ground truth.
    expect(registry.topicsForEvents(["Initialize"])).toContain(V4_INITIALIZE_TOPIC);
    expect(registry.topicsForEvents(["Swap"])).toContain(V4_SWAP_TOPIC);
    expect(registry.topicsForEvents(["ModifyLiquidity"])).toContain(V4_MODIFY_LIQUIDITY_TOPIC);
  });

  it("pools.trade TokenLaunched fragment hashes to the chain-verified topic0", () => {
    const registry = new AbiRegistry(new NoopLogger() as never);
    registry.register("PoolsTradeLaunchpad", POOLS_TRADE_LAUNCHPAD_ABI);
    expect(registry.topicsForEvents(["TokenLaunched"])).toContain(
      POOLS_TRADE_TOKEN_LAUNCHED_TOPIC,
    );
  });
});

describe("v4Identity", () => {
  it("synthetic address is the PoolId's first 20 bytes, lowercased", () => {
    expect(v4SyntheticAddress(POOL_ID.toUpperCase().replace("0X", "0x"))).toBe(
      "0xabcdef0123456789abcdef0123456789abcdef01",
    );
    expect(v4SyntheticAddress(POOL_ID)).toHaveLength(42);
  });

  it("normalizes the native zero-currency to wrapped native", () => {
    expect(normalizeV4Currency("0x0000000000000000000000000000000000000000", WETH)).toBe(WETH);
    expect(normalizeV4Currency("0xAbCd000000000000000000000000000000000001", WETH)).toBe(
      "0xabcd000000000000000000000000000000000001",
    );
  });

  it("maps the dynamic-fee flag to a null tier and keeps real tiers", () => {
    expect(v4FeeTier(V4_DYNAMIC_FEE_FLAG)).toBeNull();
    expect(v4FeeTier(3000)).toBe(3000);
    expect(v4FeeTier(0)).toBe(0);
  });

  it("inverts amount signs: negative = swapper paid in (the v3 mirror)", () => {
    // Swapper paid 100 token0 in, received 250 token1.
    const q = v4Amounts(-100n, 250n);
    expect(q.amount0In).toBe(100n);
    expect(q.amount0Out).toBe(0n);
    expect(q.amount1In).toBe(0n);
    expect(q.amount1Out).toBe(250n);
  });

  it("derives virtual reserves from L and sqrtP, and refuses liquidity 0", () => {
    const Q96 = 1n << 96n;
    // sqrtP = 2^96 → price 1:1 → reserve0 = reserve1 = L.
    const r = v4VirtualReserves(1_000_000n, Q96);
    expect(r).not.toBeNull();
    expect(r?.reserve0).toBe(1_000_000n);
    expect(r?.reserve1).toBe(1_000_000n);
    expect(v4VirtualReserves(0n, Q96)).toBeNull();
    expect(v4VirtualReserves(1n, 0n)).toBeNull();
  });
});

function initializeEvent(over: Partial<DecodedEvent> = {}): DecodedEvent {
  return {
    block: 100,
    ts: 1_700_000_000,
    blockHash: "0xbh",
    txHash: "0xtx",
    logIndex: 1,
    contract: MANAGER,
    event: "Initialize",
    signature: "Initialize(...)",
    abi: "UniswapV4PoolManager",
    args: {
      id: POOL_ID,
      currency0: "0x0000000000000000000000000000000000000000",
      currency1: "0x00000000000000000000000000000000000000aa",
      hooks: "0x4E3468951d49F2eea976Ed0d6E75FfCb44a9A544",
      fee: 3000,
      tickSpacing: 60,
      sqrtPriceX96: "79228162514264337593543950336",
      tick: 0,
    },
    ...over,
  } as DecodedEvent;
}

describe("V4PoolIndexer", () => {
  function makeIndexer() {
    const createFromV4Initialize = vi.fn(async (a: unknown) => a as never);
    const pairService = { createFromV4Initialize } as never;
    const indexer = new V4PoolIndexer(pairService, [MANAGER], WETH, new NoopLogger() as never);
    return { indexer, createFromV4Initialize };
  }

  it("creates the pair with synthetic address inputs, normalized native, hook factory", async () => {
    const { indexer, createFromV4Initialize } = makeIndexer();
    await indexer.handleEvent(initializeEvent());
    expect(createFromV4Initialize).toHaveBeenCalledTimes(1);
    const arg = createFromV4Initialize.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.poolId).toBe(POOL_ID);
    expect(arg.token0).toBe(WETH); // native normalized
    expect(arg.token1).toBe("0x00000000000000000000000000000000000000aa");
    expect(arg.hooks).toBe("0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544");
    expect(arg.feeTier).toBe(3000);
    expect((arg.ctx as Record<string, unknown>).txHash).toBe("0xtx");
  });

  it("stores a null tier for the dynamic-fee flag", async () => {
    const { indexer, createFromV4Initialize } = makeIndexer();
    await indexer.handleEvent(
      initializeEvent({ args: { ...initializeEvent().args, fee: V4_DYNAMIC_FEE_FLAG } }),
    );
    const arg = createFromV4Initialize.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.feeTier).toBeNull();
  });

  it("drops Initialize-shaped events from non-manager contracts (spoof guard)", async () => {
    const { indexer, createFromV4Initialize } = makeIndexer();
    await indexer.handleEvent(initializeEvent({ contract: "0x000000000000000000000000000000000000dead" }));
    expect(createFromV4Initialize).not.toHaveBeenCalled();
  });

  it("drops malformed PoolIds", async () => {
    const { indexer, createFromV4Initialize } = makeIndexer();
    await indexer.handleEvent(initializeEvent({ args: { ...initializeEvent().args, id: "0x1234" } }));
    expect(createFromV4Initialize).not.toHaveBeenCalled();
  });
});

const PT_LAUNCHPAD = "0x23f8209572b4a1c2ad88a42749e830791fb027f1";

function tokenLaunchedEvent(over: Partial<DecodedEvent> = {}): DecodedEvent {
  return {
    block: 200,
    ts: 1_700_000_100,
    blockHash: "0xbh",
    txHash: "0xlaunchtx",
    logIndex: 4,
    contract: PT_LAUNCHPAD,
    event: "TokenLaunched",
    signature: "TokenLaunched(...)",
    abi: "PoolsTradeLaunchpad",
    args: {
      poolId: POOL_ID,
      token: "0x39B854C14b67CE486aA2bB6068B0f1485d18F3e9",
      creator: "0xEfF166Aaf189323C58Dc27ED1206eb2C37faacdF",
      key: {
        currency0: "0x0000000000000000000000000000000000000000",
        currency1: "0x39b854c14b67ce486aa2bb6068b0f1485d18f3e9",
        fee: 2500,
        tickSpacing: 25,
        hooks: "0x0000000000000000000000000000000000000000",
      },
    },
    ...over,
  } as DecodedEvent;
}

describe("PoolsTradeLaunchIndexer", () => {
  function makeIndexer() {
    const upserts: Launch[] = [];
    const launches = {
      upsert: async (l: Launch) => {
        upserts.push(l);
      },
    } as never;
    const indexer = new PoolsTradeLaunchIndexer(
      launches,
      [PT_LAUNCHPAD],
      WETH,
      new NoopLogger() as never,
    );
    return { indexer, upserts };
  }

  it("writes a launches row joined to the v4 pair via the PoolId's synthetic address", async () => {
    const { indexer, upserts } = makeIndexer();
    await indexer.handleEvent(tokenLaunchedEvent());
    expect(upserts).toHaveLength(1);
    const l = upserts[0];
    expect(l.token).toBe("0x39b854c14b67ce486aa2bb6068b0f1485d18f3e9");
    expect(l.deployer).toBe("0xeff166aaf189323c58dc27ed1206eb2c37faacdf");
    expect(l.pool).toBe(POOL_ID.slice(0, 42));
    // Native currency0 lands wrapped, orienting graduation/pricing normally.
    expect(l.pairToken).toBe(WETH);
    expect(l.factory).toBe(PT_LAUNCHPAD);
    expect(l.txHash).toBe("0xlaunchtx");
  });

  it("ignores NOXA-shaped TokenLaunched events (different ABI)", async () => {
    const { indexer, upserts } = makeIndexer();
    await indexer.handleEvent(tokenLaunchedEvent({ abi: "NoxaLaunchFactory" }));
    expect(upserts).toHaveLength(0);
  });

  it("drops look-alike events from unlisted contracts", async () => {
    const { indexer, upserts } = makeIndexer();
    await indexer.handleEvent(
      tokenLaunchedEvent({ contract: "0x000000000000000000000000000000000000dead" }),
    );
    expect(upserts).toHaveLength(0);
  });
});
