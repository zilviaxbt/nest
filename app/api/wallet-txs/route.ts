import { NextRequest } from "next/server";
import { z } from "zod";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

const querySchema = z.object({
  address: z.string().min(1).max(200),
  page: z.coerce.number().int().min(0).optional().default(0),
  size: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "wallet-txs", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? "",
      page: searchParams.get("page") ?? undefined,
      size: searchParams.get("size") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid parameters", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const { address, page, size } = parsed.data;
    const txs = await getServices().wallet.getTransactions(address, page, size);
    return Response.json({ address, txs }, { headers: privateNoStore() });
  } catch (e) {
    console.error("GET /api/wallet-txs", e);
    return apiError(e);
  }
}
