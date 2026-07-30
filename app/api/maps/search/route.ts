import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerSearchSuggestions } from "@/lib/maps/nest-explorer-data";
import { mockSearchSuggestions } from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";

const querySchema = z.object({
  q: z.string().max(200).optional().default(""),
});

export async function GET(request: NextRequest) {
  try {
    // Typeahead: the caller debounces 200ms, so a slow typer emits ~1 req/char.
    const limited = await enforceRateLimit(request, "maps-search", 90);
    if (limited) return limited;

    const parsed = querySchema.safeParse({
      q: request.nextUrl.searchParams.get("q") ?? "",
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json({ suggestions: await indexerSearchSuggestions(parsed.data.q) });
    }

    return Response.json({ suggestions: mockSearchSuggestions(parsed.data.q) });
  } catch (e) {
    console.error("GET /api/maps/search", e);
    return apiError(e);
  }
}
