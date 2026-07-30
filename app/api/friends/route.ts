import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { getFriendsStatus } from "@/lib/social/store";

const addressQuery = z.object({
  address: z.string().min(1).max(200),
});

export async function GET(request: NextRequest) {
  try {
    const parsed = addressQuery.safeParse({
      address: request.nextUrl.searchParams.get("address") ?? "",
    });
    if (!parsed.success) {
      return Response.json({ error: "address is required" }, { status: 400 });
    }
    return Response.json(getFriendsStatus(parsed.data.address));
  } catch (e) {
    console.error("GET /api/friends", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
