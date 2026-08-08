import type { NextRequest } from "next/server";

import {
  invalidBody,
  limitByAddress,
  readJsonBody,
  relayAlerts,
} from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import { alertInboxReadSchema } from "@/lib/alerts-shared/schemas";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * POST — mark notifications read: `{ ids: number[] }` (1–500) or `{ all: true }`.
 *
 * The body carries NO owner — it is stamped from the session, so ids belonging
 * to another wallet simply match nothing (the backend updates `WHERE owner AND
 * id = ANY(...)`) and the count comes back smaller. Reading is cheap and
 * idempotent, so the per-wallet limiter sits higher than the rules one.
 * → { updated: number }
 */
export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-inbox-write", 120);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const perWallet = await limitByAddress("alerts-inbox-write", session.address, 60);
    if (perWallet) return perWallet;

    const json = await readJsonBody(request);
    if (!json.ok) return json.response;

    const parsed = alertInboxReadSchema.safeParse(json.value);
    if (!parsed.success) return invalidBody(parsed.error.flatten());
    const body = parsed.data;

    return await relayAlerts({
      path: "inbox/read",
      method: "POST",
      body: body.all === true
        ? { owner: session.address, all: true }
        : { owner: session.address, ids: body.ids },
      route: "POST /api/alerts/inbox/read",
    });
  } catch (e) {
    console.error("POST /api/alerts/inbox/read", e);
    return apiError(e);
  }
}
