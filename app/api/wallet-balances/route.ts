import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { fetchEthereumBalances } from "@/lib/ethereum/balances";
import { ETHEREUM_CHAIN_ID } from "@/lib/swap/constants";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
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
    const result =
      parsed.data.chainId === ETHEREUM_CHAIN_ID
        ? await fetchEthereumBalances(parsed.data.address)
        : await getServices().wallet.getBalances(parsed.data.address);
    return Response.json(result, { headers: privateNoStore() });
  } catch (e) {
    console.error("GET /api/wallet-balances", e);
    return apiError(e, e instanceof Error && /banned/i.test(e.message) ? 403 : 500);
  }
}
