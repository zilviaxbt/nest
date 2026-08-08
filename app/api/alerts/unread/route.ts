import type { NextRequest } from "next/server";

import { relayAlerts } from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * GET — unread count for the session wallet, for the header bell.
 *
 * Polled on a ~20s shared-cache singleton (spec §8), so the IP budget is the
 * loosest of the alerts routes — several tabs behind one NAT must not trip it.
 * Backend path is `/alerts/unread-count`; the BFF keeps the shorter `/unread`.
 * → { unread: number }
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-unread", 360);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    return await relayAlerts({
      path: "unread-count",
      method: "GET",
      query: { owner: session.address },
      route: "GET /api/alerts/unread",
    });
  } catch (e) {
    console.error("GET /api/alerts/unread", e);
    return apiError(e);
  }
}
