import { NextRequest } from "next/server";
import { z } from "zod";
import { mapsTimeRangeError } from "@/lib/maps/capabilities";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerTokenMap } from "@/lib/maps/nest-explorer-data";
import { mockTokenDetails, mockTokenGraph } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const addressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "maps-token", 60);
    if (limited) return limited;

    const { address: raw } = await params;
    const parsed = addressSchema.safeParse(decodeURIComponent(raw));
    if (!parsed.success) {
      return Response.json({ error: "Invalid token address" }, { status: 400 });
    }

    const rangeError = mapsTimeRangeError(request.nextUrl.searchParams.get("timeRange"));
    if (rangeError) return Response.json({ error: rangeError }, { status: 400 });
    const address = parsed.data;
    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json(await indexerTokenMap(address));
    }

    return Response.json({
      token: mockTokenDetails(address),
      graph: mockTokenGraph(address),
    });
  } catch (e) {
    console.error("GET /api/maps/token/[address]", e);
    return apiError(e);
  }
}
