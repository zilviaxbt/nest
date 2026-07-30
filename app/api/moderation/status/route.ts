import { NextRequest } from "next/server";
import { z } from "zod";

import { apiError } from "@/lib/api-error";
import { getClientIp } from "@/lib/http/client-ip";
import { getWalletModerationStatus } from "@/lib/moderation/store";
import { rateLimit } from "@/lib/rate-limit";

const querySchema = z.object({
  address: z.string().min(1).max(200),
});

/**
 * Public wallet status for connect-time checks.
 * Does not require a moderator session.
 */
export async function GET(request: NextRequest) {
  try {
    const ip = getClientIp(request);
    if (!(await rateLimit(`mod-status:ip:${ip}`, 120, 60_000))) {
      return apiError(new Error("Too many requests"), 429);
    }

    const parsed = querySchema.safeParse({
      address: request.nextUrl.searchParams.get("address") ?? "",
    });
    if (!parsed.success) {
      return Response.json({ error: "Invalid address" }, { status: 400 });
    }

    const status = getWalletModerationStatus(parsed.data.address);
    return Response.json(status, {
      headers: { "Cache-Control": "private, no-store" },
      status: status.banned ? 403 : 200,
    });
  } catch (e) {
    console.error("GET /api/moderation/status", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
