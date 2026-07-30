import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { getOrSet } from "@/lib/indexer/cache";

const querySchema = z.object({
  address: z.string().min(1).max(200),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "wallet-pnl", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? "",
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const { address } = parsed.data;
    const pnl = await getOrSet(
      `wallet-pnl:${address.toLowerCase()}`,
      () => getServices().wallet.getPnl(address),
      30_000
    );
    return Response.json(pnl, { headers: privateNoStore() });
  } catch (e) {
    console.error("GET /api/wallet-pnl", e);
    return apiError(e);
  }
}
