import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { indexerWalletMap } from "@/lib/maps/nest-explorer-data";
import { mockWalletDetails, mockWalletGraph } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const addressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    const { address: raw } = await params;
    const parsed = addressSchema.safeParse(decodeURIComponent(raw));
    if (!parsed.success) {
      return Response.json({ error: "Invalid wallet address" }, { status: 400 });
    }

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
