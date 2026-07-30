import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerHolders } from "@/lib/maps/nest-explorer-data";
import { mockHolders } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const querySchema = z.object({
  token: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "maps-holders", 60);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      token: searchParams.get("token") ?? "",
      limit: searchParams.get("limit") ?? undefined,
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json(
        await indexerHolders(parsed.data.token, parsed.data.limit),
      );
    }

    const holders = mockHolders().slice(0, parsed.data.limit);
    return Response.json({ holders, total: mockHolders().length });
  } catch (e) {
    console.error("GET /api/maps/holders", e);
    return apiError(e);
  }
}
