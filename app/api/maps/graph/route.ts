import { NextRequest } from "next/server";
import { z } from "zod";
import { mapsTimeRangeError } from "@/lib/maps/capabilities";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { readJsonBody } from "@/lib/http/read-json-body";
import { indexerExpandGraph } from "@/lib/maps/nest-explorer-data";
import { mockExpandGraph } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const bodySchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  viewMode: z.enum(["wallet", "token"]),
  // One hop only (see indexerExpandGraph); no UI sends depth today.
  depth: z.literal(1).optional(),
  timeRange: z.enum(["24h", "7d", "30d", "90d", "1y", "all"]).optional(),
  source: z.enum(["mock", "indexer"]).optional(),
});

export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "maps-graph", 20, 60_000, "fail-closed");
    if (limited) return limited;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = bodySchema.safeParse(body.data);
    if (!parsed.success) {
      return Response.json({ error: "Invalid body", details: parsed.error.flatten() }, { status: 400 });
    }

    const { address, viewMode, timeRange, source: bodySource } = parsed.data;
    const rangeError = mapsTimeRangeError(timeRange);
    if (rangeError) return Response.json({ error: rangeError }, { status: 400 });
    const source = resolveMapsSource(request, bodySource);

    if (source === "indexer") {
      return Response.json({ graph: await indexerExpandGraph(address, viewMode) });
    }

    return Response.json({ graph: mockExpandGraph(address, viewMode) });
  } catch (e) {
    console.error("POST /api/maps/graph", e);
    return apiError(e);
  }
}
