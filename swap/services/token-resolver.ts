import { erc20Abi, getAddress, keccak256 } from "viem";
import { ETH_LOGO, knownTokenLogo } from "@/lib/known-token-logos";
import { SwapError } from "../domain/errors";
import { isNativeAddress, normalizeTokenAddress } from "../domain/native-token";
import { isSupportedChainId } from "../domain/chains";
import { makeTokenRef, tokenKey, type TokenRef } from "../domain/token-ref";
import { getRpcClient } from "../rpc/rpc-clients";

const NATIVE_ETH: Omit<TokenRef, "chainId"> = {
  address: "0x0000000000000000000000000000000000000000",
  symbol: "ETH",
  name: "Ether",
  decimals: 18,
  isNative: true,
  // The resolver is what the swap ticket renders from, so it must carry the
  // logo or the panel falls back to letter-tiles. ERC-20 metadata reads give
  // us symbol/name/decimals but never an image — the known-logo table is the
  // same one the token modal already uses, so both surfaces agree.
  logoUrl: ETH_LOGO,
};

/**
 * A resolved token plus the keccak256 of its runtime code, taken from the
 * getCode the resolver performs anyway. Server-only: `codeHash` feeds the Stock
 * Token detector (swap/domain/stock-tokens.ts) and never reaches the browser,
 * whose TokenRef type is unchanged.
 */
export interface ResolvedToken {
  token: TokenRef;
  /** null for native ETH, which has no code. */
  codeHash: `0x${string}` | null;
}

/**
 * Resolves a TokenRef (identity = chainId + address) for the requested token.
 *
 * - Native ETH resolves without any network call.
 * - ERC-20 metadata is read from the chain's RPC and cached briefly. Malformed
 *   metadata is handled defensively and pasted tokens are verified to have
 *   bytecode on the selected chain.
 */
export class TokenResolver {
  private cache = new Map<string, { resolved: ResolvedToken; expires: number }>();
  private readonly ttlMs = 5 * 60 * 1000;

  async resolve(chainId: number, address: string): Promise<TokenRef> {
    return (await this.resolveIdentity(chainId, address)).token;
  }

  /** resolve(), plus the codehash of the bytecode it already fetched: zero extra RPC calls. */
  async resolveIdentity(chainId: number, address: string): Promise<ResolvedToken> {
    if (!isSupportedChainId(chainId)) {
      throw new SwapError("UNSUPPORTED_CHAIN", `Chain ${chainId} is not supported.`);
    }
    const normalized = normalizeTokenAddress(address);
    if (isNativeAddress(normalized)) {
      return { token: { chainId, ...NATIVE_ETH }, codeHash: null };
    }

    const key = tokenKey(chainId, normalized);
    const hit = this.cache.get(key);
    if (hit && Date.now() < hit.expires) return hit.resolved;

    const client = getRpcClient(chainId);
    if (!client) {
      throw new SwapError("PROVIDER_UNAVAILABLE", `No RPC configured for chain ${chainId}.`, {
        detail: { chainId },
      });
    }

    const bytecode = await client.getCode({ address: getAddress(normalized) }).catch(() => undefined);
    if (!bytecode || bytecode === "0x") {
      throw new SwapError("INVALID_TOKEN", "No contract found at that address on this chain.", {
        detail: { chainId, address: normalized },
      });
    }

    const [symbol, name, decimals] = await Promise.all([
      client
        .readContract({ address: getAddress(normalized), abi: erc20Abi, functionName: "symbol" })
        .catch(() => undefined),
      client
        .readContract({ address: getAddress(normalized), abi: erc20Abi, functionName: "name" })
        .catch(() => undefined),
      client
        .readContract({ address: getAddress(normalized), abi: erc20Abi, functionName: "decimals" })
        .catch(() => undefined),
    ]);

    if (decimals === undefined) {
      throw new SwapError("INVALID_TOKEN", "That token does not expose ERC-20 decimals.", {
        detail: { chainId, address: normalized },
      });
    }

    const ref = makeTokenRef({
      chainId,
      address: normalized,
      symbol: symbol !== undefined ? String(symbol) : undefined,
      name: name !== undefined ? String(name) : undefined,
      decimals: Number(decimals),
      logoUrl: knownTokenLogo(normalized, symbol !== undefined ? String(symbol) : undefined),
    });
    const resolved: ResolvedToken = { token: ref, codeHash: keccak256(bytecode) };
    this.cache.set(key, { resolved, expires: Date.now() + this.ttlMs });
    return resolved;
  }
}
