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
  it("calls getPair and accepts only the registered address", async () => {
    const contracts = new Contracts({ call: async (to: string, data: string) => {
      expect(to).toBe(factory);
      expect(data.slice(0, 10)).toBe("0xe6a43905");
      return abi.encode(["address"], [pool]);
    } } as never);
    expect(await contracts.isRegisteredPool(pool, state)).toBe(true);
    expect(await contracts.isRegisteredPool(TOKEN, state)).toBe(false);
  });
  it("includes the v3 fee tier in getPool and refuses unknown tiers", async () => {
    let calls = 0;
    const contracts = new Contracts({ call: async (to: string, data: string) => {
      calls++;
      expect(to).toBe(factory);
      expect(data.slice(0, 10)).toBe("0x1698ee82");
      expect(BigInt("0x" + data.slice(-64))).toBe(500n);
      return abi.encode(["address"], [pool]);
    } } as never);
    expect(await contracts.isRegisteredPool(pool, { ...state, version: "v3", feeTier: 500 })).toBe(true);
    expect(await contracts.isRegisteredPool(pool, { ...state, version: "v3", feeTier: null })).toBe(false);
    expect(calls).toBe(1);
  });
});
