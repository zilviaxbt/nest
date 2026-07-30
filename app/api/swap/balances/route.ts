import type { NextRequest } from "next/server";
import { erc20Abi, formatUnits, getAddress, isAddress } from "viem";
import { getSwapServices, SwapError } from "@/swap";
import { isNativeAddress, normalizeTokenAddress } from "@/swap/domain/native-token";
import { isSupportedChainId } from "@/swap/domain/chains";
import { getRpcClient } from "@/swap/rpc/rpc-clients";
import { newCorrelationId, swapRateLimit, getClientIp, respondError } from "../_lib/http";

export interface LiveBalanceEntry {
  chainId: number;
  address: `0x${string}`;
  /** Human-readable balance (same shape the swap UI already consumes). */
  balance: number;
  /** Base-unit integer string. */
  balanceRaw: string;
  decimals: number;
}

/**
 * Live on-chain balances for specific tokens.
 *
 * Prefer this over `/api/wallet-balances` for the swap widget: portfolio
 * balances come from Blockscout and can lag well past a confirmed Uniswap
 * swap, which leaves MAX using a stale (too high) amount.
 */
export async function GET(req: NextRequest) {
  const correlationId = newCorrelationId();
  try {
    getSwapServices();
    if (!(await swapRateLimit(`swap-balances:${getClientIp(req)}`, 60, 60_000))) {
      throw new SwapError("PROVIDER_RATE_LIMITED", "Too many requests.");
    }

    const { searchParams } = req.nextUrl;
    const ownerRaw = searchParams.get("owner") ?? "";
    if (!isAddress(ownerRaw)) {
      throw new SwapError("VALIDATION_ERROR", "Invalid wallet address.");
    }
    const owner = getAddress(ownerRaw);

    // tokens=chainId:address&tokens=chainId:address …
    const specs = searchParams.getAll("token");
    if (specs.length === 0 || specs.length > 8) {
      throw new SwapError("VALIDATION_ERROR", "Provide 1–8 token=chainId:address params.");
    }

    const seen = new Set<string>();
    const balances: LiveBalanceEntry[] = [];

    await Promise.all(
      specs.map(async (spec) => {
        const colon = spec.indexOf(":");
        if (colon <= 0) return;
        const chainId = Number(spec.slice(0, colon));
        const tokenRaw = spec.slice(colon + 1);
        if (!Number.isInteger(chainId) || !isSupportedChainId(chainId)) return;
        if (!isAddress(tokenRaw) && !isNativeAddress(tokenRaw)) return;

        let address: `0x${string}`;
        try {
          address = normalizeTokenAddress(tokenRaw);
        } catch {
          return;
        }

        const key = `${chainId}:${address.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);

        const client = getRpcClient(chainId);
        if (!client) return;

        try {
          if (isNativeAddress(address)) {
            const raw = await client.getBalance({ address: owner });
            balances.push({
              chainId,
              address,
              balance: Number(formatUnits(raw, 18)),
              balanceRaw: raw.toString(),
              decimals: 18,
            });
            return;
          }

          const token = getAddress(address);
          const [raw, decimals] = await Promise.all([
            client.readContract({
              address: token,
              abi: erc20Abi,
              functionName: "balanceOf",
              args: [owner],
            }),
            client
              .readContract({ address: token, abi: erc20Abi, functionName: "decimals" })
              .catch(() => 18),
          ]);
          const dec = Number(decimals);
          balances.push({
            chainId,
            address: token,
            balance: Number(formatUnits(raw, dec)),
            balanceRaw: raw.toString(),
            decimals: dec,
          });
        } catch {
          /* skip tokens that fail to read — never fabricate */
        }
      })
    );

    return Response.json(
      { owner, balances },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    return respondError(e, correlationId);
  }
}
