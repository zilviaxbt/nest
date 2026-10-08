import { AbiCoder } from "ethers";
import { describe, expect, it } from "vitest";

import { Contracts } from "./Contracts";

/**
 * Failure classification in the metadata readers (the 10^12 mispricing lesson).
 *
 * The readers used to swallow EVERY failure into their fallbacks — decimals()
 * defaulted to 18 even when the network was down, and the caller then persisted
 * that guess as a permanent fact. Now only DETERMINISTIC failures (the contract
 * reverted, or answered bytes that don't decode — e.g. the "0x" a contract
 * without the method returns) may produce a fallback; transport failures are
 * rethrown so callers know the truth is UNKNOWN.
 */

const abi = AbiCoder.defaultAbiCoder();
const TOKEN = "0xaaaa000000000000000000000000000000000001";

/** Selectors for the calls the metadata readers issue. */
const SEL = {
  symbol: "0x95d89b41",
  name: "0x06fdde03",
  decimals: "0x313ce567",
  totalSupply: "0x18160ddd",
} as const;

/** The wrapped shape HttpChainClient.withRetry rethrows after retry exhaustion. */
function transportError(): Error {
  return new Error('RPC "call" failed after 9 attempt(s): socket hang up');
}

function revertError(): Error {
  return new Error('RPC "call" failed after 1 attempt(s): execution reverted');
}

type Responder = (data: string) => Promise<string>;

/** Contracts over a scripted eth_call fake keyed by function selector. */
function makeContracts(handlers: Partial<Record<keyof typeof SEL, Responder>>): Contracts {
  return new Contracts({
    call: async (_to: string, data: string) => {
      for (const [fn, sel] of Object.entries(SEL)) {
        if (data.startsWith(sel)) {
          const h = handlers[fn as keyof typeof SEL];
          if (h) return h(data);
          throw new Error(`unexpected call to ${fn}`);
        }
      }
      throw new Error(`unrecognized selector ${data.slice(0, 10)}`);
    },
  } as never);
}

const okString = (s: string): Responder => async () => abi.encode(["string"], [s]);
const okUint = (n: bigint): Responder => async () => abi.encode(["uint256"], [n]);

describe("Contracts.getTokenMetadata failure classification", () => {
  it("resolves real metadata (control)", async () => {
    const contracts = makeContracts({
      symbol: okString("USDC"),
      name: okString("USD Coin"),
      decimals: okUint(6n),
      totalSupply: okUint(1_000_000n),
    });
    const meta = await contracts.getTokenMetadata(TOKEN);
    expect(meta).toEqual({ symbol: "USDC", name: "USD Coin", decimals: 6, totalSupply: "1000000" });
  });

  it("REJECTS when decimals() fails for transport reasons — never a silent 18", async () => {
    const contracts = makeContracts({
      symbol: okString("USDC"),
      name: okString("USD Coin"),
      decimals: async () => {
        throw transportError();
      },
      totalSupply: okUint(1n),
    });
    await expect(contracts.getTokenMetadata(TOKEN)).rejects.toThrow(/socket hang up/);
  });

  it("defaults decimals to 18 when the contract deterministically reverts", async () => {
    const contracts = makeContracts({
      symbol: okString("WEIRD"),
      name: okString("Weird"),
      decimals: async () => {
        throw revertError();
      },
      totalSupply: okUint(1n),
    });
    expect((await contracts.getTokenMetadata(TOKEN)).decimals).toBe(18);
  });

  it('defaults decimals to 18 when the contract answers "0x" (method absent)', async () => {
    const contracts = makeContracts({
      symbol: okString("WEIRD"),
      name: okString("Weird"),
      decimals: async () => "0x", // decodes to BUFFER_OVERRUN — deterministic
      totalSupply: okUint(1n),
    });
    expect((await contracts.getTokenMetadata(TOKEN)).decimals).toBe(18);
  });

  it("still decodes bytes32 symbols via the fallback ABI (MKR-style tokens)", async () => {
    // A bytes32 answer fails the string decode DETERMINISTICALLY; that must
    // keep routing to the bytes32 ABI, not bubble up as a failure.
    const bytes32Symbol = abi.encode(["bytes32"], ["0x4d4b520000000000000000000000000000000000000000000000000000000000"]);
    const contracts = makeContracts({
      symbol: async () => bytes32Symbol,
      name: okString("Maker"),
      decimals: okUint(18n),
      totalSupply: okUint(1n),
    });
    expect((await contracts.getTokenMetadata(TOKEN)).symbol).toBe("MKR");
  });

  it("REJECTS when symbol() fails for transport reasons instead of minting an address-based name", async () => {
    const contracts = makeContracts({
      symbol: async () => {
        throw transportError();
      },
      name: okString("USD Coin"),
      decimals: okUint(6n),
      totalSupply: okUint(1n),
    });
    await expect(contracts.getTokenMetadata(TOKEN)).rejects.toThrow(/socket hang up/);
  });

  it("substitutes the short address when symbol/name deterministically revert", async () => {
    const contracts = makeContracts({
      symbol: async () => {
        throw revertError();
      },
      name: async () => {
        throw revertError();
      },
      decimals: okUint(6n),
      totalSupply: okUint(1n),
    });
    const meta = await contracts.getTokenMetadata(TOKEN);
    expect(meta.symbol).toBe("0xaaaa…0001");
    expect(meta.decimals).toBe(6);
  });

  it('returns "0" totalSupply on revert but REJECTS on transport', async () => {
    const reverting = makeContracts({
      totalSupply: async () => {
        throw revertError();
      },
    });
    expect(await reverting.getTotalSupply(TOKEN)).toBe("0");

    const dark = makeContracts({
      totalSupply: async () => {
        throw transportError();
      },
    });
    await expect(dark.getTotalSupply(TOKEN)).rejects.toThrow(/socket hang up/);
  });
});


describe("Contracts factory reverse registration", () => {
  const pool = "0x1111111111111111111111111111111111111111";
  const factory = "0x2222222222222222222222222222222222222222";
  const state = { version: "v2" as const, factory, token0: TOKEN,
    token1: "0x3333333333333333333333333333333333333333", reserve0: 1n, reserve1: 2n,
    sqrtPriceX96: null, feeTier: 3000 };
  const GET_PAIR = "0xe6a43905";
  const GET_POOL_BY_FEE = "0x1698ee82";
  /** getPool(address,address,int24): the Slipstream-style registry (Openfair, Ramses CL). */
  const GET_POOL_BY_SPACING = "0x28af8d0b";
  const TICK_SPACING = "0xd0c93a7c";
  const address = (a: string) => abi.encode(["address"], [a]);

  it("calls getPair and accepts only the registered address", async () => {
    const contracts = new Contracts({ call: async (to: string, data: string) => {
      expect(to).toBe(factory);
      expect(data.slice(0, 10)).toBe(GET_PAIR);
      return address(pool);
    } } as never);
    expect(await contracts.poolRegistration(pool, state)).toEqual({ status: "registered" });
    expect(await contracts.poolRegistration(TOKEN, state)).toEqual({ status: "other", registered: pool });
  });

  it("includes the v3 fee tier in getPool and refuses unknown tiers", async () => {
    let calls = 0;
    const contracts = new Contracts({ call: async (to: string, data: string) => {
      calls++;
      expect(to).toBe(factory);
      expect(data.slice(0, 10)).toBe(GET_POOL_BY_FEE);
      expect(BigInt("0x" + data.slice(-64))).toBe(500n);
      return address(pool);
    } } as never);
    expect(await contracts.poolRegistration(pool, { ...state, version: "v3", feeTier: 500 })).toEqual({ status: "registered" });
    expect(await contracts.poolRegistration(pool, { ...state, version: "v3", feeTier: null })).toEqual({ status: "unsupported" });
    expect(calls).toBe(1);
  });

  it("reports the zero address as unregistered, a state a lagging endpoint can produce", async () => {
    const contracts = new Contracts({ call: async () => address("0x0000000000000000000000000000000000000000") } as never);
    expect(await contracts.poolRegistration(pool, state)).toEqual({ status: "unregistered" });
  });

  it("asks a tickSpacing-keyed factory with the pool's own tickSpacing when the fee-keyed getter reverts", async () => {
    const seen: string[] = [];
    const contracts = new Contracts({ call: async (to: string, data: string) => {
      const sel = data.slice(0, 10);
      seen.push(`${to}:${sel}`);
      if (sel === GET_POOL_BY_FEE) throw revertError();
      if (sel === TICK_SPACING) return abi.encode(["int24"], [2000n]);
      if (sel === GET_POOL_BY_SPACING) {
        expect(BigInt("0x" + data.slice(-64))).toBe(2000n);
        return address(pool);
      }
      throw new Error(`unexpected selector ${sel}`);
    } } as never);
    const v3 = { ...state, version: "v3" as const, feeTier: 10000 };
    expect(await contracts.poolRegistration(pool, v3)).toEqual({ status: "registered" });
    expect(seen).toEqual([`${factory}:${GET_POOL_BY_FEE}`, `${pool}:${TICK_SPACING}`, `${factory}:${GET_POOL_BY_SPACING}`]);
  });

  it("is unsupported when no getter answers or the pool names no factory, without guessing", async () => {
    const reverting = new Contracts({ call: async () => {
      throw revertError();
    } } as never);
    expect(await reverting.poolRegistration(pool, state)).toEqual({ status: "unsupported" });
    expect(await reverting.poolRegistration(pool, { ...state, version: "v3", feeTier: 500 })).toEqual({ status: "unsupported" });
    const silent = new Contracts({ call: async () => "0x" } as never); // method absent: undecodable answer
    expect(await silent.poolRegistration(pool, state)).toEqual({ status: "unsupported" });
    let calls = 0;
    const unasked = new Contracts({ call: async () => {
      calls++;
      return address(pool);
    } } as never);
    expect(await unasked.poolRegistration(pool, { ...state, factory: "" })).toEqual({ status: "unsupported" });
    expect(calls).toBe(0);
  });

  it("rethrows a transport failure from any registry read instead of answering", async () => {
    const dark = new Contracts({ call: async () => {
      throw transportError();
    } } as never);
    await expect(dark.poolRegistration(pool, state)).rejects.toThrow(/socket hang up/);
    const spacingDark = new Contracts({ call: async (_to: string, data: string) => {
      if (data.startsWith(GET_POOL_BY_FEE)) throw revertError();
      throw transportError();
    } } as never);
    await expect(spacingDark.poolRegistration(pool, { ...state, version: "v3", feeTier: 500 })).rejects.toThrow(/socket hang up/);
  });
});

/**
 * factory() and fee() decide a pool's stored identity, which can no longer be
 * rewritten, and whether it is trusted. Swallowing a transport failure there
 * once stored "" or null for real pools; only a deterministic failure may.
 */
describe("Contracts.getPoolState identity reads", () => {
  const pool = "0x1111111111111111111111111111111111111111";
  const T0 = "0x4444444444444444444444444444444444444444";
  const T1 = "0x5555555555555555555555555555555555555555";
  const F = "0x2222222222222222222222222222222222222222";
  const SELECTORS = {
    token0: "0x0dfe1681",
    token1: "0xd21220a7",
    factory: "0xc45a0155",
    getReserves: "0x0902f1ac",
    slot0: "0x3850c7bd",
    fee: "0xddca3f43",
    balanceOf: "0x70a08231",
  } as const;
  type Fn = keyof typeof SELECTORS;
  const answers: Record<Fn, () => string> = {
    token0: () => abi.encode(["address"], [T0]),
    token1: () => abi.encode(["address"], [T1]),
    factory: () => abi.encode(["address"], [F]),
    getReserves: () => abi.encode(["uint112", "uint112", "uint32"], [10n, 20n, 1n]),
    slot0: () => abi.encode(["uint160", "int24", "uint16", "uint16", "uint16", "uint8", "bool"], [2n ** 96n, 0n, 0n, 0n, 0n, 0n, true]),
    fee: () => abi.encode(["uint24"], [500n]),
    balanceOf: () => abi.encode(["uint256"], [7n]),
  };
  /** A pool answering every read normally except the scripted overrides. */
  function poolContracts(overrides: Partial<Record<Fn, () => string>>): Contracts {
    return new Contracts({ call: async (_to: string, data: string) => {
      const fn = (Object.keys(SELECTORS) as Fn[]).find((k) => data.startsWith(SELECTORS[k]));
      if (!fn) throw new Error(`unexpected selector ${data.slice(0, 10)}`);
      return (overrides[fn] ?? answers[fn])();
    } } as never);
  }
  const fail = (err: () => Error) => () => {
    throw err();
  };

  it("keeps an empty factory for a pool that deterministically has no factory()", async () => {
    const state = await poolContracts({ factory: fail(revertError) }).getPoolState(pool);
    expect(state).toMatchObject({ version: "v2", factory: "", token0: T0, token1: T1 });
  });

  it("rethrows a transport failure of factory() instead of resolving the pool with an empty factory", async () => {
    await expect(poolContracts({ factory: fail(transportError) }).getPoolState(pool)).rejects.toThrow(/socket hang up/);
  });

  it("reads a V3 pool's fee tier, and null only when fee() deterministically fails", async () => {
    const v3 = { getReserves: fail(revertError) };
    expect((await poolContracts(v3).getPoolState(pool)).feeTier).toBe(500);
    expect((await poolContracts({ ...v3, fee: fail(revertError) }).getPoolState(pool)).feeTier).toBeNull();
  });

  it("rethrows a transport failure of fee() instead of resolving the pool with a null tier", async () => {
    const dark = poolContracts({ getReserves: fail(revertError), fee: fail(transportError) });
    await expect(dark.getPoolState(pool)).rejects.toThrow(/socket hang up/);
  });
});
