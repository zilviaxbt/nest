import { getSwapConfig, NEST_FEE_HARD_CAP_BPS } from "../config/swap-config";
import { SwapError } from "./errors";
import type { ExecutionKind } from "./route-kind";

export type FeeCollectionMode =
  | "UNISWAP_INTEGRATOR_FEE"
  | "PROVIDER_REFERRAL"
  | "NO_FEE";

export interface ResolvedFeePolicy {
  mode: FeeCollectionMode;
  bps: number;
  /** Only present for UNISWAP_INTEGRATOR_FEE; always the server treasury. */
  recipient?: `0x${string}`;
}

/**
 * Resolve the fee policy for a route. The fee is chosen EXCLUSIVELY by the
 * server; the client can neither set nor influence bps, recipient, or mode.
 *
 * - Classic / UniswapX routes support the Uniswap integrator fee, so we apply it
 *   when a treasury address is configured.
 * - Chained routes currently do not support an integrator fee, so we explicitly
 *   use NO_FEE and disclose "$0.00" to the user. We never fabricate fee support.
 *
 * `feeBps` is the per-wallet tier resolved server-side (standard vs discounted).
 * When omitted it defaults to the standard fee. It is validated against the
 * configured tiers so an out-of-band value can never inflate the fee.
 */
export function resolveFeePolicy(executionKind: ExecutionKind, feeBps?: number): ResolvedFeePolicy {
  const cfg = getSwapConfig();
  const bps = clampTierBps(feeBps ?? cfg.fee.baseBps);

  if (bps <= 0) {
    return { mode: "NO_FEE", bps: 0 };
  }

  if (executionKind === "CHAINED") {
    // Chained/bridge routes do not support an integrator fee in the current API.
    return { mode: "NO_FEE", bps: 0 };
  }

  if (!cfg.fee.treasury) {
    // Fee configured but no treasury to receive it — refuse to invent a recipient.
    return { mode: "NO_FEE", bps: 0 };
  }

  return {
    mode: "UNISWAP_INTEGRATOR_FEE",
    bps,
    recipient: cfg.fee.treasury,
  };
}

/**
 * Constrain a requested tier fee to a configured, safe value. Only a bps present
 * in the fee ladder (or 0) is ever accepted; anything else falls back to the
 * base fee so a bad input can never charge more than policy allows.
 */
function clampTierBps(bps: number): number {
  const cfg = getSwapConfig();
  if (!Number.isFinite(bps) || bps < 0) return cfg.fee.baseBps;
  if (bps > NEST_FEE_HARD_CAP_BPS) return cfg.fee.baseBps;
  if (bps === 0 || allowedTierBps().has(bps)) return bps;
  // Unknown tier — never trust it; charge the base fee.
  return cfg.fee.baseBps;
}

/** The set of fee tiers (bps) the server may legitimately charge. */
function allowedTierBps(): Set<number> {
  const cfg = getSwapConfig();
  return new Set(cfg.fee.tiers.map((t) => t.bps));
}

/** Human-readable fee percent, e.g. 15 bps -> "0.15". */
export function bpsToPercentString(bps: number): string {
  return (bps / 100).toFixed(2);
}

/**
 * Verify at execution time that the fee recorded in the stored quote is still a
 * valid server-chosen fee. Guards against a stored quote being executed with a
 * fee that no longer matches configuration.
 *
 * Because the fee is now tiered per wallet ($NEST holders get a discount) and a
 * wallet's holdings can change within a quote's short lifetime, we do NOT
 * re-derive the exact tier here. Instead we assert the stored fee is one of the
 * currently-configured tiers, routed to the current treasury — which keeps the
 * critical invariants (fee can never exceed policy, recipient can never be
 * changed) while honoring whichever tier was locked in at quote time.
 */
export function assertFeeIntegrity(
  stored: { feeMode: FeeCollectionMode; feeBps: number; feeRecipient?: string },
  executionKind: ExecutionKind
): void {
  const cfg = getSwapConfig();

  // A zero/NO_FEE quote is always acceptable (it can never over-charge).
  if (stored.feeMode === "NO_FEE") {
    if (stored.feeBps === 0) return;
    throw feeMismatch(stored);
  }

  // Non-zero integrator fee: chained routes must never carry one.
  if (executionKind === "CHAINED") throw feeMismatch(stored);

  const treasury = cfg.fee.treasury?.toLowerCase();
  const recipientMatches = !!treasury && stored.feeRecipient?.toLowerCase() === treasury;
  const tierAllowed = allowedTierBps().has(stored.feeBps) && stored.feeBps > 0;

  if (stored.feeMode !== "UNISWAP_INTEGRATOR_FEE" || !recipientMatches || !tierAllowed) {
    throw feeMismatch(stored);
  }
}

function feeMismatch(stored: unknown): SwapError {
  const cfg = getSwapConfig();
  return new SwapError("QUOTE_MISMATCH", "Fee policy changed since quote was issued.", {
    detail: {
      stored,
      allowedTiers: [...allowedTierBps()],
      treasury: cfg.fee.treasury,
    },
  });
}
