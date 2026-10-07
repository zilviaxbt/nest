import { Interface, decodeBytes32String } from "ethers";

import type { IChainClient } from "../interfaces";
import { isDeterministicRevert } from "../rpc/HttpChainClient";
import { resolveTokenLogoUri } from "../utils/logoUri";

/**
 * Typed, minimal on-chain readers for ERC-20 tokens and Uniswap-V2 pairs.
 *
 * These wrap `eth_call` so the indexer can resolve token metadata and pair
 * composition/reserves directly from the chain — no third-party metadata APIs.
 */

const ERC20 = new Interface([
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

const V3_POOL = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function factory() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);

// Some legacy tokens return bytes32 for symbol/name instead of string.
const ERC20_BYTES32 = new Interface([
  "function symbol() view returns (bytes32)",
  "function name() view returns (bytes32)",
]);

/** NOXA Fun and similar launchpad tokens expose `logo()` → IPFS or https URI. */
const TOKEN_LOGO = new Interface([
  "function logo() view returns (string)",
]);

const PAIR = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function factory() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);

const V2_FACTORY = new Interface([
  "function getPair(address token0, address token1) view returns (address)",
]);
const V3_FACTORY = new Interface([
  "function getPool(address token0, address token1, uint24 fee) view returns (address)",
]);
/**
 * Slipstream-style concentrated-liquidity factories key their registry by tick
 * spacing instead of fee. On this chain that is Openfair's pool factory
 * (0x1ac9db4a…) and Ramses' (0xe0c4ceb9…); both revert on the fee-keyed getter
 * (probed 2026-10-07).
 */
const TICK_SPACING_FACTORY = new Interface([
  "function getPool(address token0, address token1, int24 tickSpacing) view returns (address)",
]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * What a pool's claimed factory answers when asked for the pool by its tokens
 * (see {@link Contracts.poolRegistration}).
 *  - `registered`: the factory's registry names this pool.
 *  - `unregistered`: it names the zero address, i.e. it does not know the pool,
 *    or does not know it YET on an endpoint that lags the one that served the
 *    pool's own reads.
 *  - `other`: it names a different pool, so the pool's claim is false.
 *  - `unsupported`: the factory has no registry getter we know how to ask.
 */
export type PoolRegistration =
  | { readonly status: "registered" }
  | { readonly status: "unregistered" }
  | { readonly status: "other"; readonly registered: string }
  | { readonly status: "unsupported" };

export interface TokenMetadata {
  symbol: string;
  name: string;
  decimals: number;
  /** Raw total supply (base units) as a decimal string; "0" if unavailable. */
  totalSupply: string;
}

export interface PairComposition {
  token0: string;
  token1: string;
  factory: string;
}

export interface Reserves {
  reserve0: bigint;
  reserve1: bigint;
}

/** Unified pool state for both V2 and V3 pools. */
export interface PoolState {
  version: "v2" | "v3";
  token0: string;
  token1: string;
  factory: string;
  /** V2: AMM reserves. V3: raw token balances held by the pool (for TVL). */
  reserve0: bigint;
  reserve1: bigint;
  /** V3 only: current sqrt price (Q64.96); null for V2. */
  sqrtPriceX96: bigint | null;
  /**
   * Fee in hundredths of a basis point, the unit Uniswap itself uses: 500 =
   * 0.05%, 3000 = 0.30%, 10000 = 1%.
   *
   * Read from the pool for V3, where the tier varies per pool and two pools for
   * the same pair can differ. Fixed at 3000 for V2, which has one hardcoded
   * 0.30% fee. Null only when a V3 pool deterministically has no `fee()`; a
   * transport failure makes getPoolState throw instead.
   */
  feeTier: number | null;
}

/** Every classic V2 pool charges 0.30%; the constant is in the pair contract. */
const V2_FEE_TIER = 3000;

/**
 * True when a failed token-metadata read is DETERMINISTIC — the contract
 * answered with a revert, or answered bytes we cannot decode (a contract that
 * simply lacks the method returns "0x", which decodes to BAD_DATA/BUFFER_OVERRUN)
 * — so substituting a documented fallback value is safe and permanent.
 *
 * A transport/RPC failure means the truth is UNKNOWN: the metadata readers must
 * rethrow instead of silently defaulting. Defaulting `decimals` on a transport
 * blip once persisted 18 for 6-decimal tokens and mispriced them by 10^12.
 */
function isDeterministicCallFailure(err: unknown): boolean {
  if (isDeterministicRevert(err)) return true;
  const code = (err as { code?: unknown } | null)?.code;
  // ethers decode-layer failures: the call SUCCEEDED but the answer does not
  // match the ABI — deterministic per contract, retrying cannot change it.
  // These codes must only ever come from this class's own decodeFunctionResult:
  // ethers raises them for malformed provider replies too, which is why the
  // chain client's errors carry no code but CALL_EXCEPTION (HttpChainClient).
  return (
    code === "BAD_DATA" ||
    code === "BUFFER_OVERRUN" ||
    code === "NUMERIC_FAULT" ||
    code === "INVALID_ARGUMENT" ||
    code === "UNEXPECTED_ARGUMENT"
  );
}

export class Contracts {
  constructor(private readonly client: IChainClient) {}

  /**
   * Ask the factory a pool names as its own whether it registered that pool,
   * instead of trusting the pool's factory() answer: a counterfeit can return
   * any factory, but cannot make a real factory's registry name it.
   *
   * V2 asks getPair(token0, token1). V3 asks getPool(token0, token1, fee) and,
   * when the factory has no such getter, getPool(token0, token1, tickSpacing)
   * with the pool's own tickSpacing(): the tickSpacing-keyed registry still
   * has to name this exact address, so reading the key from the pool trusts
   * nothing. A pool with no factory() or no fee tier cannot be asked at all.
   *
   * A getter that reverts or answers undecodable bytes is `unsupported`; a
   * transport failure is rethrown, because "unknown" must never be recorded
   * as an answer about the contract.
   */
  public async poolRegistration(address: string, state: PoolState): Promise<PoolRegistration> {
    const pool = address.toLowerCase();
    if (!state.factory) return { status: "unsupported" };
    if (state.version === "v2") {
      const answer = await this.askRegistry(state.factory, V2_FACTORY, "getPair", [state.token0, state.token1]);
      return answer === null ? { status: "unsupported" } : registrationOf(answer, pool);
    }
    if (state.feeTier == null) return { status: "unsupported" };
    const byFee = await this.askRegistry(state.factory, V3_FACTORY, "getPool", [
      state.token0,
      state.token1,
      state.feeTier,
    ]);
    if (byFee !== null) return registrationOf(byFee, pool);
    const tickSpacing = await this.readTickSpacing(pool);
    if (tickSpacing === null) return { status: "unsupported" };
    const bySpacing = await this.askRegistry(state.factory, TICK_SPACING_FACTORY, "getPool", [
      state.token0,
      state.token1,
      tickSpacing,
    ]);
    return bySpacing === null ? { status: "unsupported" } : registrationOf(bySpacing, pool);
  }

  /** One registry lookup; null when the factory deterministically cannot answer it. */
  private async askRegistry(
    factory: string,
    registry: Interface,
    method: "getPair" | "getPool",
    args: unknown[],
  ): Promise<string | null> {
    try {
      const res = await this.client.call(factory, registry.encodeFunctionData(method, args));
      return String(registry.decodeFunctionResult(method, res)[0]).toLowerCase();
    } catch (err) {
      if (isDeterministicCallFailure(err)) return null;
      throw err;
    }
  }

  /** A concentrated-liquidity pool's tickSpacing(); null when it deterministically has none. */
  private async readTickSpacing(address: string): Promise<bigint | null> {
    try {
      const res = await this.client.call(address, V3_POOL.encodeFunctionData("tickSpacing"));
      return V3_POOL.decodeFunctionResult("tickSpacing", res)[0] as bigint;
    } catch (err) {
      if (isDeterministicCallFailure(err)) return null;
      throw err;
    }
  }

  /** Read ERC-20 metadata, tolerating string- or bytes32-typed symbol/name. */
  public async getTokenMetadata(address: string): Promise<TokenMetadata> {
    const [symbol, name, decimals, totalSupply] = await Promise.all([
      this.readStringOrBytes32(address, "symbol"),
      this.readStringOrBytes32(address, "name"),
      this.getDecimals(address),
      this.getTotalSupply(address),
    ]);
    return {
      symbol: symbol || shortAddress(address),
      name: name || shortAddress(address),
      decimals,
      totalSupply,
    };
  }

  /** Read a token's on-chain logo URI (NOXA `logo()`). Returns null if unavailable. */
  public async getTokenLogo(address: string): Promise<string | null> {
    try {
      const res = await this.client.call(address, TOKEN_LOGO.encodeFunctionData("logo"));
      const raw = TOKEN_LOGO.decodeFunctionResult("logo", res)[0] as string;
      return resolveTokenLogoUri(String(raw));
    } catch {
      return null;
    }
  }

  /**
   * Read ERC-20 total supply (raw). Returns "0" when the contract will not
   * answer totalSupply() (deterministic). Transport failures are rethrown —
   * "0" must document a contract's shape, never mask an RPC outage.
   */
  public async getTotalSupply(address: string): Promise<string> {
    try {
      const res = await this.client.call(address, ERC20.encodeFunctionData("totalSupply"));
      return (ERC20.decodeFunctionResult("totalSupply", res)[0] as bigint).toString();
    } catch (err) {
      if (isDeterministicCallFailure(err)) return "0";
      throw err;
    }
  }

  public async getPairComposition(address: string): Promise<PairComposition> {
    const [t0, t1, factory] = await Promise.all([
      this.client.call(address, PAIR.encodeFunctionData("token0")),
      this.client.call(address, PAIR.encodeFunctionData("token1")),
      this.readFactory(address),
    ]);
    return {
      token0: (PAIR.decodeFunctionResult("token0", t0)[0] as string).toLowerCase(),
      token1: (PAIR.decodeFunctionResult("token1", t1)[0] as string).toLowerCase(),
      factory,
    };
  }

  /**
   * A pool's own factory() answer, lowercased; "" only when the contract
   * deterministically has none. A transport failure is rethrown: the factory
   * becomes part of the pool's stored identity, which can no longer be
   * rewritten, and it decides whether the pool is trusted, so "" must describe
   * the contract and never an RPC blip.
   */
  private async readFactory(address: string): Promise<string> {
    try {
      const res = await this.client.call(address, PAIR.encodeFunctionData("factory"));
      return (PAIR.decodeFunctionResult("factory", res)[0] as string).toLowerCase();
    } catch (err) {
      if (isDeterministicCallFailure(err)) return "";
      throw err;
    }
  }

  public async getReserves(address: string): Promise<Reserves> {
    const res = await this.client.call(address, PAIR.encodeFunctionData("getReserves"));
    const decoded = PAIR.decodeFunctionResult("getReserves", res);
    return { reserve0: decoded[0] as bigint, reserve1: decoded[1] as bigint };
  }

  /** V3 pool spot price (sqrtPriceX96) from slot0. */
  public async getSqrtPriceX96(address: string): Promise<bigint> {
    const res = await this.client.call(address, V3_POOL.encodeFunctionData("slot0"));
    // Some V3 forks (e.g. Algebra) return a slot0 tuple with a different shape,
    // which breaks strict ABI decoding. sqrtPriceX96 is always the first word,
    // so read it directly to stay compatible across forks.
    if (typeof res === "string" && res.length >= 66) {
      return BigInt(res.slice(0, 66));
    }
    return V3_POOL.decodeFunctionResult("slot0", res)[0] as bigint;
  }

  /** ERC-20 balance of `holder` (used to value V3 pool TVL). */
  public async getBalanceOf(token: string, holder: string): Promise<bigint> {
    const res = await this.client.call(token, ERC20.encodeFunctionData("balanceOf", [holder]));
    return ERC20.decodeFunctionResult("balanceOf", res)[0] as bigint;
  }

  /**
   * Resolve a pool's full state, auto-detecting V2 vs V3.
   *
   * V2 pools answer `getReserves()`; V3 pools answer `slot0()` instead. For V3 we
   * report the pool's raw token balances as reserves so TVL can be valued, and
   * the sqrtPriceX96 so the spot price can be derived.
   */
  public async getPoolState(address: string): Promise<PoolState> {
    const comp = await this.getPairComposition(address);

    // Try V2 reserves first (cheapest, most common on classic forks).
    try {
      const reserves = await this.getReserves(address);
      return {
        version: "v2",
        ...comp,
        reserve0: reserves.reserve0,
        reserve1: reserves.reserve1,
        sqrtPriceX96: null,
        feeTier: V2_FEE_TIER,
      };
    } catch (err) {
      // Only a DETERMINISTIC failure proves "not a V2 pool". A transport error
      // proves nothing — falling through would burn the V3 retry budget and
      // could end in slot0's deterministic revert, mislabeling a real V2 pool
      // as not-a-pair for callers that classify failures.
      if (!isDeterministicCallFailure(err)) throw err;
      /* not a V2 pool — fall through to V3 */
    }

    // V3: price from slot0, TVL from the pool's token balances.
    const [sqrtPriceX96, reserve0, reserve1, feeTier] = await Promise.all([
      this.getSqrtPriceX96(address),
      this.getBalanceOf(comp.token0, address).catch(() => 0n),
      this.getBalanceOf(comp.token1, address).catch(() => 0n),
      this.readFeeTier(address),
    ]);
    return { version: "v3", ...comp, reserve0, reserve1, sqrtPriceX96, feeTier };
  }

  /**
   * fee() for pool resolution: null only when the pool deterministically has
   * none. A transport failure is rethrown, since the tier is what the factory
   * registry is asked by; a null from an RPC blip would make a real pool
   * unverifiable.
   */
  private async readFeeTier(address: string): Promise<number | null> {
    try {
      return await this.getFeeTier(address);
    } catch (err) {
      if (isDeterministicCallFailure(err)) return null;
      throw err;
    }
  }

  /**
   * V3 pool fee tier. Resolved here rather than from the factory's `PoolCreated`
   * event because most pools are discovered lazily from a Swap or Sync log —
   * anything that predates the backfill window has no creation event to read.
   */
  public async getFeeTier(address: string): Promise<number> {
    const res = await this.client.call(address, V3_POOL.encodeFunctionData("fee"));
    return Number(V3_POOL.decodeFunctionResult("fee", res)[0]);
  }

  /**
   * decimals() drives every price computation, so the 18 default is only safe
   * when the CONTRACT is what refused to answer (deterministic). On a transport
   * failure the real value might be 6 — persisting 18 would misprice the token
   * by 10^12 — so the unknown is rethrown for the caller to classify.
   */
  public async getDecimals(address: string): Promise<number> {
    try {
      const res = await this.client.call(address, ERC20.encodeFunctionData("decimals"));
      return Number(ERC20.decodeFunctionResult("decimals", res)[0]);
    } catch (err) {
      if (isDeterministicCallFailure(err)) return 18; // contract lacks decimals()
      throw err;
    }
  }

  /**
   * String first, bytes32 second (legacy MKR-style tokens): a string decode of
   * a bytes32 answer fails DETERMINISTICALLY (BAD_DATA), which is exactly the
   * cue to try the other ABI. Transport failures are rethrown at both levels —
   * "" means "this contract has no readable symbol/name", never "the network
   * was down when we asked".
   */
  private async readStringOrBytes32(address: string, fn: "symbol" | "name"): Promise<string> {
    try {
      const res = await this.client.call(address, ERC20.encodeFunctionData(fn));
      return (ERC20.decodeFunctionResult(fn, res)[0] as string).trim();
    } catch (err) {
      if (!isDeterministicCallFailure(err)) throw err;
      try {
        const res = await this.client.call(address, ERC20_BYTES32.encodeFunctionData(fn));
        const raw = ERC20_BYTES32.decodeFunctionResult(fn, res)[0] as string;
        return decodeBytes32String(raw).replace(/\0/g, "").trim();
      } catch (err2) {
        if (!isDeterministicCallFailure(err2)) throw err2;
        return "";
      }
    }
  }
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Classify a registry's answer (lowercased) for `pool` (lowercased). */
function registrationOf(answer: string, pool: string): PoolRegistration {
  if (answer === pool) return { status: "registered" };
  if (answer === ZERO_ADDRESS) return { status: "unregistered" };
  return { status: "other", registered: answer };
}
