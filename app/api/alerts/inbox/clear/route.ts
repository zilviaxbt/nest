import type { NextRequest } from "next/server";

import { limitByAddress, relayAlerts } from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * POST — clear the session wallet's whole fired history, and with it the SPENT
 * one-shot rules behind those rows (the cap counts muted and spent rules alike,
 * so this is the only way 30 fired alerts stop blocking the 31st).
 *
 * The request takes NO body: the owner is stamped from the proven session, so
 * there is nothing a client could name. Live rules — enabled, or recurring —
 * are untouched, which makes `deletedRules` exactly the number of cap slots
 * handed back; a non-zero one means refetch the rules list.
 * → 200 { deletedNotifications: number, deletedRules: number }
 */
export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-inbox-write", 120);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const perWallet = await limitByAddress("alerts-inbox-write", session.address, 60);
    if (perWallet) return perWallet;

    return await relayAlerts({
      path: "inbox/clear",
      method: "POST",
      body: { owner: session.address },
      route: "POST /api/alerts/inbox/clear",
    });
  } catch (e) {
    console.error("POST /api/alerts/inbox/clear", e);
    return apiError(e);
  }
}
