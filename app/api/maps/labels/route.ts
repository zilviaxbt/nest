import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { indexerLabels } from "@/lib/maps/nest-explorer-data";
import { mockLabels } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const querySchema = z.object({
  addresses: z.string().min(1),
});

export async function GET(request: NextRequest) {
  try {
    const parsed = querySchema.safeParse({
      addresses: request.nextUrl.searchParams.get("addresses") ?? "",
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const list = parsed.data.addresses.split(",").map((a) => a.trim()).filter(Boolean);
    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json({ labels: await indexerLabels(list) });
    }

    return Response.json({ labels: mockLabels(list) });
  } catch (e) {
    console.error("GET /api/maps/labels", e);
    return apiError(e);
  }
}
