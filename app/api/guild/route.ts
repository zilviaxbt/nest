import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { getGuildStatus, searchGuilds } from "@/lib/guild/store";

const querySchema = z.object({
  address: z.string().min(1).max(200).optional(),
  q: z.string().max(100).optional(),
});

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      address: searchParams.get("address") ?? undefined,
      q: searchParams.get("q") ?? undefined,
    });

    const q = parsed.success ? parsed.data.q?.trim() : searchParams.get("q")?.trim();
    if (q) {
      return Response.json({ guilds: searchGuilds(q) });
    }

    const address = parsed.success ? parsed.data.address : searchParams.get("address");
    if (!address) {
      return Response.json({ error: "address or q is required" }, { status: 400 });
    }

    const status = await getGuildStatus(address);
    return Response.json(status);
  } catch (e) {
    console.error("GET /api/guild", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
