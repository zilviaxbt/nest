import { NextRequest } from "next/server";
import { z } from "zod";
import { mapsTimeRangeError } from "@/lib/maps/capabilities";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerWalletMap } from "@/lib/maps/nest-explorer-data";
import { mockWalletDetails, mockWalletGraph } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const addressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "maps-wallet", 60);
    if (limited) return limited;

    const { address: raw } = await params;
    const parsed = addressSchema.safeParse(decodeURIComponent(raw));
    if (!parsed.success) {
      return Response.json({ error: "Invalid wallet address" }, { status: 400 });
    }

    const rangeError = mapsTimeRangeError(request.nextUrl.searchParams.get("timeRange"));
    if (rangeError) return Response.json({ error: rangeError }, { status: 400 });
    const address = parsed.data;
    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json(await indexerWalletMap(address));
    }

    return Response.json({
      wallet: mockWalletDetails(address),
      graph: mockWalletGraph(address),
    });
  } catch (e) {
    console.error("GET /api/maps/wallet/[address]", e);
    return apiError(e);
  }
}
