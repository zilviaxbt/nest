import type { NextRequest } from "next/server";

import {
  invalidBody,
  limitByAddress,
  readJsonBody,
  relayAlerts,
  requireOwnerMatchesSession,
} from "@/app/api/alerts/_lib/upstream";
import { requireWalletSession } from "@/app/api/_lib/session";
import {
  alertRuleCreateSchema,
  validateAlertParams,
  validateAlertTarget,
} from "@/lib/alerts-shared/schemas";
import { apiError } from "@/lib/api-error";
import { privateNoStore } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";

/**
 * GET — the session wallet's alert rules, with the cap the backend enforces.
 *
 * Owner-scoped, not public: the address is taken from the session, so there is
 * no query param that could point this at somebody else's rules.
 * → { rules: AlertRuleDto[], count: number, cap: number }
 */
export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-rules-read", 240);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    return await relayAlerts({
      path: "rules",
      method: "GET",
      query: { owner: session.address },
      route: "GET /api/alerts/rules",
    });
  } catch (e) {
    console.error("GET /api/alerts/rules", e);
    return apiError(e);
  }
}

/**
 * POST — create a rule for the session wallet.
 *
 * The body carries `owner` so the client states which wallet it believes it is
 * arming; it must equal the session wallet (403) and the session's copy is what
 * travels upstream. Target/params get their semantic pass here via the shared
 * registry and again backend-side, which also owns the 30-rule cap (surfaced as
 * 409 { error, limit }).
 * → 201 { rule: AlertRuleDto }
 */
export async function POST(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "alerts-rules-write", 60);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const perWallet = await limitByAddress("alerts-rules-write", session.address, 20);
    if (perWallet) return perWallet;

    const json = await readJsonBody(request);
    if (!json.ok) return json.response;

    const parsed = alertRuleCreateSchema.safeParse(json.value);
    if (!parsed.success) return invalidBody(parsed.error.flatten());
    const body = parsed.data;

    const forbidden = requireOwnerMatchesSession(body.owner, session.address);
    if (forbidden) return forbidden;

    const target = validateAlertTarget(body.condition, body.target);
    if (!target.ok) {
      return Response.json({ error: target.error }, { status: 400, headers: privateNoStore() });
    }
    const params = validateAlertParams(body.condition, body.params);
    if (!params.ok) {
      return Response.json({ error: params.error }, { status: 400, headers: privateNoStore() });
    }

    return await relayAlerts({
      path: "rules",
      method: "POST",
      body: {
        owner: session.address,
        condition: body.condition,
        target: target.target,
        params: params.params,
        // The picker's display name, already scrubbed and capped by the shared
        // schema (which resolves an unusable one to null — the same as none).
        ...(body.label != null ? { label: body.label } : {}),
        ...(body.cooldownSec !== undefined ? { cooldownSec: body.cooldownSec } : {}),
        ...(body.oneShot !== undefined ? { oneShot: body.oneShot } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      },
      route: "POST /api/alerts/rules",
    });
  } catch (e) {
    console.error("POST /api/alerts/rules", e);
    return apiError(e);
  }
}
