import type { NextRequest } from "next/server";
import { z } from "zod";

import {
  invalidBody,
  limitByAddress,
  readJsonBody,
  relayAlerts,
  requireOwnerMatchesSession,
} from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import { alertRulePatchSchema } from "@/lib/alerts-shared/schemas";
import { apiError } from "@/lib/api-error";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/** Rule ids are BIGSERIAL — a positive integer, whatever the path string says. */
const ruleIdSchema = z.coerce.number().int().positive();

function parseRuleId(raw: string): number | Response {
  const parsed = ruleIdSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: "Invalid rule id" }, { status: 400, headers: privateNoStore() });
  }
  return parsed.data;
}

/**
 * PATCH — edit one of the session wallet's rules (mute/unmute, cooldown,
 * one-shot, params).
 *
 * The owner sent upstream is the session's, so the backend's `WHERE id AND
 * owner` scoping answers 404 for a rule this wallet does not own — identical to
 * a rule that does not exist, which is what keeps foreign ids undiscoverable.
 * `params` can only be judged against the STORED rule's condition, so the BFF
 * relays it structurally and the backend does the semantic pass.
 * → 200 { rule: AlertRuleDto }
 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const limited = await enforceRateLimit(request, "alerts-rules-write", 60);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const perWallet = await limitByAddress("alerts-rules-write", session.address, 20);
    if (perWallet) return perWallet;

    const id = parseRuleId((await context.params).id);
    if (typeof id !== "number") return id;

    const json = await readJsonBody(request);
    if (!json.ok) return json.response;

    const parsed = alertRulePatchSchema.safeParse(json.value);
    if (!parsed.success) return invalidBody(parsed.error.flatten());
    const body = parsed.data;

    const forbidden = requireOwnerMatchesSession(body.owner, session.address);
    if (forbidden) return forbidden;

    return await relayAlerts({
      path: `rules/${id}`,
      method: "PATCH",
      body: {
        owner: session.address,
        ...(body.params !== undefined ? { params: body.params } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.oneShot !== undefined ? { oneShot: body.oneShot } : {}),
        ...(body.cooldownSec !== undefined ? { cooldownSec: body.cooldownSec } : {}),
      },
      route: "PATCH /api/alerts/rules/:id",
    });
  } catch (e) {
    console.error("PATCH /api/alerts/rules/[id]", e);
    return apiError(e);
  }
}

/**
 * DELETE — remove one of the session wallet's rules (frees a slot under the cap).
 * Not the session wallet's rule → 404, same as a missing one.
 * → 200 { deleted: true }
 */
export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const limited = await enforceRateLimit(request, "alerts-rules-write", 60);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const perWallet = await limitByAddress("alerts-rules-write", session.address, 20);
    if (perWallet) return perWallet;

    const id = parseRuleId((await context.params).id);
    if (typeof id !== "number") return id;

    return await relayAlerts({
      path: `rules/${id}`,
      method: "DELETE",
      query: { owner: session.address },
      route: "DELETE /api/alerts/rules/:id",
    });
  } catch (e) {
    console.error("DELETE /api/alerts/rules/[id]", e);
    return apiError(e);
  }
}
