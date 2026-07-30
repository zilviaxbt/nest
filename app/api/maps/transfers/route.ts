import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerTransfers } from "@/lib/maps/nest-explorer-data";
import { mockWalletDetails } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const querySchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  page: z.coerce.number().int().min(0).optional().default(0),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "maps-transfers", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? "",
      page: searchParams.get("page") ?? undefined,
      pageSize: searchParams.get("pageSize") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const { address, page, pageSize } = parsed.data;
    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json(await indexerTransfers(address, page, pageSize));
    }

    const all = mockWalletDetails(address).recentTransfers;
    const start = page * pageSize;
    const transfers = all.slice(start, start + pageSize);

    return Response.json({ transfers, total: all.length, page, pageSize });
  } catch (e) {
    console.error("GET /api/maps/transfers", e);
    return apiError(e);
  }
}
