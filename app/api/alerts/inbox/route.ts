import type { NextRequest } from "next/server";
import { z } from "zod";

import { invalidBody, relayAlerts } from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * Cursor page of the session wallet's fired alerts. `cursor` is the previous
 * page's `nextCursor` (an id — the backend paginates on fire-ordered BIGSERIAL,
 * newest first), absent for the first page. The backend caps limit at 100.
 */
const inboxQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.coerce.number().int().positive().optional(),
});

/**
 * GET — the session wallet's alert inbox. Owner-scoped like the rules list:
 * there is no owner query param, so no wallet can page through another's.
 * → { notifications: AlertNotificationDto[], nextCursor: number | null }
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-inbox-read", 240);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const parsed = inboxQuerySchema.safeParse({
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
      cursor: request.nextUrl.searchParams.get("cursor") ?? undefined,
    });
    if (!parsed.success) return invalidBody(parsed.error.flatten());

    return await relayAlerts({
      path: "inbox",
      method: "GET",
      query: {
        owner: session.address,
        limit: parsed.data.limit,
        cursor: parsed.data.cursor,
      },
      route: "GET /api/alerts/inbox",
    });
  } catch (e) {
    console.error("GET /api/alerts/inbox", e);
    return apiError(e);
  }
}
