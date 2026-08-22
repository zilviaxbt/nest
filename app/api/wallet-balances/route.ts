import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { fetchEthereumBalances } from "@/lib/ethereum/balances";
import { ETHEREUM_CHAIN_ID } from "@/lib/swap/constants";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";
import { assertNotBanned } from "@/lib/moderation/store";

const querySchema = z.object({
  address: z.string().min(1).max(200),
  /** Optional: 1 → Ethereum mainnet (Blockscout). Absent → active chain. */
  chainId: z.coerce.number().int().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "wallet-balances", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? "",
      chainId: searchParams.get("chainId") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    assertNotBanned(parsed.data.address);
    const { address, chainId } = parsed.data;
    // Short per-wallet cache: getBalances is the heaviest BFF fan-out (token
    // list + per-token metadata backfills), and the wallet page fetches this
    // URL twice concurrently on load — single-flight collapses that to one
    // pipeline run, and 15s is well inside how long the indexed balances lag
    // anyway. The response header stays private/no-store toward browsers; the
    // shared server cache leaks nothing new since the endpoint already serves
    // identical data for a given address to any caller.
    const result = await getOrSet(
      chainId === ETHEREUM_CHAIN_ID
        ? `wallet-balances:eth:${address.toLowerCase()}`
        : `wallet-balances:${address.toLowerCase()}`,
      () =>
        chainId === ETHEREUM_CHAIN_ID
          ? fetchEthereumBalances(address)
          : getServices().wallet.getBalances(address),
      15_000,
    );
    return Response.json(result, { headers: privateNoStore() });
  } catch (e) {
    console.error("GET /api/wallet-balances", e);
    return apiError(e, e instanceof Error && /banned/i.test(e.message) ? 403 : 500);
  }
}
