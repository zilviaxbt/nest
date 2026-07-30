import type { NextRequest } from "next/server";
import { getSwapServices } from "@/swap";
import { swapLogger } from "@/swap/observability/logger";
import { newCorrelationId, respondError, swapRateLimit, type SwapOpsContext } from "../_lib/http";

/**
 * Records reconciled per call. Each one costs a provider status request, so this
 * is the hard bound on how much upstream quota a single sweep can spend.
 */
const SWEEP_LIMIT = 100;

/** Deployment-wide, not per-IP: the cap that matters is total provider load. */
const SWEEP_CALLS_PER_MINUTE = 6;

/**
 * Reconciliation sweep, for an external scheduler (cron, pm2, an uptime hook)
 * to call on an interval.
 *
 * Reconciliation otherwise only happens while a client is polling, so closing
 * the tab mid-swap leaves the record non-terminal forever. Next.js has no
 * built-in scheduler and a request handler is the wrong place for a background
 * timer, so the choice is an endpoint a scheduler drives or opportunistic
 * sweeping on some other request path — and the latter both couples a user's
 * latency to N provider calls and stops working exactly when traffic is quiet,
 * which is when abandoned swaps pile up.
 *
 * Authenticated with the Nest Ops shared secret (`NEST_OPS_INGEST_TOKEN`, sent
 * as `x-nest-ops-token`) and rate limited: open, this is a direct lever for
 * burning the Uniswap API quota.
 */
export async function POST(req: NextRequest) {
  const correlationId = newCorrelationId();
  const startedAt = Date.now();
  const ctx: SwapOpsContext = { stage: "sweep", route: "/api/swap/sweep", startedAt };
  try {
    const token = process.env.NEST_OPS_INGEST_TOKEN?.trim();
    // The backend monitor treats an unset token as "no auth required" because it
    // binds to loopback. This route is publicly routable, so an unset token has
    // to mean disabled, never open.
    if (!token) {
      return Response.json({ error: "sweep is not configured" }, { status: 503 });
    }
    if (req.headers.get("x-nest-ops-token") !== token) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (!(await swapRateLimit("sweep", SWEEP_CALLS_PER_MINUTE, 60_000))) {
      return Response.json({ error: "rate limited" }, { status: 429 });
    }

    const reconciled = await getSwapServices().swapService.sweep(SWEEP_LIMIT);
    swapLogger.info("sweep.completed", {
      correlationId,
      durationMs: Date.now() - startedAt,
      reconciled,
    });
    return Response.json({ reconciled }, { headers: { "x-correlation-id": correlationId } });
  } catch (e) {
    return respondError(e, correlationId, ctx);
  }
}
