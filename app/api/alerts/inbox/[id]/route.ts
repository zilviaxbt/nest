import type { NextRequest } from "next/server";
import { z } from "zod";

import { limitByAddress, relayAlerts } from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/** Notification ids are BIGSERIAL — a positive integer, whatever the path says. */
const notificationIdSchema = z.coerce.number().int().positive();

/**
 * DELETE — drop ONE fired row from the session wallet's history.
 *
 * This is not a view preference: a one-shot rule disables itself when it fires
 * and then sits invisible while still counting against the 30-rule cap, so
 * deleting its fired row is what deletes the SPENT RULE behind it and hands the
 * slot back (the backend does both in one transaction and reports which).
 * `ruleDeleted: true` means the caller should refetch the rules list. A live
 * rule — enabled, or recurring — is never touched.
 *
 * Owner-scoped upstream from the session, so another wallet's id is a 404,
 * identical to one that never existed.
 * → 200 { deleted: true, ruleDeleted: boolean }
 */
export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const limited = await enforceRateLimit(request, "alerts-inbox-write", 120);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const perWallet = await limitByAddress("alerts-inbox-write", session.address, 60);
    if (perWallet) return perWallet;

    const parsed = notificationIdSchema.safeParse((await context.params).id);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid notification id" },
        { status: 400, headers: privateNoStore() },
      );
    }

    return await relayAlerts({
      path: `inbox/${parsed.data}`,
      method: "DELETE",
      query: { owner: session.address },
      route: "DELETE /api/alerts/inbox/:id",
    });
  } catch (e) {
    console.error("DELETE /api/alerts/inbox/[id]", e);
    return apiError(e);
  }
}
