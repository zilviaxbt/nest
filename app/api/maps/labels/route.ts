import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerLabels } from "@/lib/maps/nest-explorer-data";
import { mockLabels } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

/** Enrichment fans out one explorer read per address (capped again in indexerLabels). */
const MAX_ADDRESSES = 200;
const ADDRESS_LENGTH = 42;

const querySchema = z.object({
  addresses: z
    .string()
    .min(1)
    .max(MAX_ADDRESSES * (ADDRESS_LENGTH + 1))
    .transform((v) =>
      v
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean),
    )
    .refine(
      (list) => list.length > 0 && list.length <= MAX_ADDRESSES,
      `1 to ${MAX_ADDRESSES} addresses per request`,
    )
    .refine(
      (list) => list.every((a) => /^0x[a-fA-F0-9]{40}$/.test(a)),
      "invalid address",
    ),
});

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "maps-labels", 30);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      addresses: request.nextUrl.searchParams.get("addresses") ?? "",
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const list = parsed.data.addresses;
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
