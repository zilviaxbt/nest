/**
 * Deterministic stand-in for TokenResolver in route tests: no RPC, and each
 * known address answers with fixed metadata and the keccak256 of its "code".
 * Test-only; route tests install it with
 *   vi.mock("@/swap/services/token-resolver", async () => ({
 *     TokenResolver: (await import("@/swap/testing/stub-token-resolver")).StubTokenResolver,
 *   }));
 */
import { keccak256, toHex } from "viem";
import { SwapError } from "../domain/errors";
import { makeTokenRef, type TokenRef } from "../domain/token-ref";
import type { ResolvedToken } from "../services/token-resolver";
import {
  HOOD_MEMECOIN,
  HOOD_MEMECOIN_CODEHASH,
  ISSUER_CODEHASH,
  NATIVE,
  NVDA,
  UNLISTED_ISSUER_TOKEN,
  USDG,
} from "./region-fixtures";

const TOKENS: Record<string, { symbol: string; name: string; decimals: number; codeHash: `0x${string}` | null }> = {
  [NATIVE]: { symbol: "ETH", name: "Ether", decimals: 18, codeHash: null },
  [USDG]: { symbol: "USDG", name: "Global Dollar", decimals: 6, codeHash: keccak256(toHex("usdg runtime code")) },
  [NVDA]: { symbol: "NVDA", name: "NVIDIA • Robinhood Token", decimals: 18, codeHash: ISSUER_CODEHASH },
  [HOOD_MEMECOIN]: { symbol: "HOOD", name: "HOOD", decimals: 18, codeHash: HOOD_MEMECOIN_CODEHASH },
  [UNLISTED_ISSUER_TOKEN]: { symbol: "NEWT", name: "New • Robinhood Token", decimals: 18, codeHash: ISSUER_CODEHASH },
};

export class StubTokenResolver {
  /** Every call, across all instances: lets a test prove a refusal happened before resolution. */
  static calls: string[] = [];

  async resolveIdentity(chainId: number, address: string): Promise<ResolvedToken> {
    StubTokenResolver.calls.push(`${chainId}:${address.toLowerCase()}`);
    const entry = TOKENS[address.toLowerCase()];
    if (!entry) throw new SwapError("INVALID_TOKEN", "No contract found at that address on this chain.");
    const { codeHash, ...meta } = entry;
    return { token: makeTokenRef({ chainId, address, ...meta }), codeHash };
  }

  async resolve(chainId: number, address: string): Promise<TokenRef> {
    return (await this.resolveIdentity(chainId, address)).token;
  }
}
