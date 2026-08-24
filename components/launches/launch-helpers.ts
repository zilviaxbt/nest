/**
 * Launch helpers — the single home for the launch-DTO accessors that used to
 * be triplicated across app/launchpads/LaunchpadsClient, home's
 * NewLaunchesSection, and trending's GraduationCard.
 *
 * The Launch zod schema (blockchain/types/launch.ts) is .passthrough(): the
 * backend's enrichment keys (source, launchpad_name, launchpad_url,
 * graduation_target, price_usd, …) ride along untyped. Every accessor here
 * reads them defensively — each new field is optional and falls back to
 * today's shapes, so the UI renders identically whether it's fed the current
 * DTO or the enriched multi-pad one.
 *
 * DOM-free and node-testable by design.
 */

import type { Launch } from "@/lib/types";
import { EM_DASH, toFiniteNumber } from "@/lib/format";

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

/** Default graduation target (ETH) when the DTO carries none. */
export const DEFAULT_GRADUATION_TARGET = 4.2;

function readString(launch: Launch, key: string): string | null {
  const v = (launch as Record<string, unknown>)[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/* ─── Identity ─── */

export function launchDisplayName(launch: Launch): string {
  const typ = launch.selling_token_type;
  if (typ && typ !== "none" && typ !== "null") return typ;
  const col = launch.selling_token_collection;
  if (col && col !== "none" && col !== "null") {
    if (ADDR_RE.test(col)) return col.slice(0, 6) + "…" + col.slice(-4);
    return col;
  }
  return "Unknown";
}

export function launchAssetId(launch: Launch): string | null {
  const token = readString(launch, "token_address");
  if (token && ADDR_RE.test(token)) return token;
  const col = launch.selling_token_collection;
  if (col && ADDR_RE.test(col)) return col;
  return null;
}

/** The launch's AMM pool address, when one exists (candles/spark charts). */
export function launchPoolAddress(launch: Launch): string | null {
  return readString(launch, "pool_address") ?? launch.vault_address ?? null;
}

/**
 * Card/row destination. Prefers the in-app pair page; a launch that has no
 * pool yet falls back to its own launchpad URL, then the caller-supplied
 * registry URL for its pad, then the launchpads page itself — never a
 * hardcoded external site.
 */
export function launchHref(launch: Launch, padUrl?: string | null): string {
  const pair = readString(launch, "pair_href");
  if (pair) return pair;
  const pool = readString(launch, "pool_address") ?? launch.vault_address;
  if (pool) return `/pair/${pool}`;
  return readString(launch, "launchpad_url") ?? padUrl ?? "/launchpads";
}

/* ─── Launchpad provenance (all optional — enrichment fields) ─── */

/** The pad slug this launch came from (backend `source`, legacy `launch_source`). */
export function launchSource(launch: Launch): string | null {
  return readString(launch, "source") ?? readString(launch, "launch_source");
}

/** Human pad name when the DTO carries one. */
export function launchPadName(launch: Launch): string | null {
  return readString(launch, "launchpad_name") ?? readString(launch, "launchpadName");
}

/** Per-launch launchpad URL when the DTO carries one. */
export function launchPadUrl(launch: Launch): string | null {
  return readString(launch, "launchpad_url") ?? readString(launch, "launchpadUrl");
}

/* ─── Graduation ─── */

export function graduationTarget(launch: Launch): number {
  const t = toFiniteNumber(
    (launch as { graduation_target?: number }).graduation_target ??
      (launch as { graduationTarget?: number }).graduationTarget,
  );
  return t != null && t > 0 ? t : DEFAULT_GRADUATION_TARGET;
}

export function graduationProgress(launch: Launch): number | null {
  const cached = toFiniteNumber((launch as { graduation_progress?: number }).graduation_progress);
  if (cached != null) return cached;
  if (launch.sale_status?.toLowerCase() === "finished") return 100;
  const currentPool = toFiniteNumber(launch.native_token_quantity);
  if (currentPool == null) return null;
  return Math.max(0, Math.min(100, (currentPool / graduationTarget(launch)) * 100));
}

/* ─── Market fields ─── */

export function launchPriceUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { price_usd?: number }).price_usd);
}

export function launchMcapUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { market_cap_usd?: number }).market_cap_usd);
}

export function launchVolume24hUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { volume_24h_usd?: number }).volume_24h_usd);
}

export function launchLiquidityUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { liquidity_usd?: number }).liquidity_usd);
}

export function launchInitialBuyEth(launch: Launch): number | null {
  return toFiniteNumber(
    (launch as { initial_buy_amount?: number }).initial_buy_amount ??
      (launch as { initialBuyAmount?: number }).initialBuyAmount,
  );
}

export function launchImageUrl(launch: Launch): string | null {
  return (launch as { image_url?: string | null }).image_url ?? null;
}

export function launchCreatedMs(launch: Launch): number {
  return new Date(launch.created_at ?? launch.updated_at ?? 0).getTime() || 0;
}

/* ─── Deployer history (backend launch_outcomes; see docs/proposals/deployer-safety-score.md) ─── */

export interface DeployerHistory {
  tier: "first-launch" | "established" | "mixed" | "high-risk";
  /** PRIOR tokens JUDGED so far (young never counts) — ≤ totalPrior during backfill. */
  launches: number;
  active: number;
  inactive: number;
  collapsed: number;
  /**
   * Prior tokens old enough to judge or already collapsed — the denominator a
   * complete record must reach. Absent on a backend that predates it —
   * treated as unknown coverage, never good enough to claim a clean record.
   */
  totalPrior?: number;
  /** Every prior launch at any age — what "too new to judge" counts. */
  rawPrior?: number;
}

const DEPLOYER_TIERS = new Set(["first-launch", "established", "mixed", "high-risk"]);

/**
 * The deployer's PRIOR record riding on the DTO as `deployer_history` (the
 * card's own token already subtracted server-side). Null when the backend has
 * not scored anything for this deployer yet, and null on ANY malformed shape —
 * counts must be non-negative integers whose buckets sum to `launches`, so a
 * corrupt row can never render as "1st launch" while hiding collapses.
 */
export function launchDeployerHistory(launch: Launch): DeployerHistory | null {
  const h = (launch as Record<string, unknown>).deployer_history as DeployerHistory | null | undefined;
  if (!h || typeof h !== "object") return null;
  if (!DEPLOYER_TIERS.has(h.tier)) return null;
  const counts = [h.launches, h.active, h.inactive, h.collapsed];
  if (!counts.every((n) => Number.isInteger(n) && n >= 0)) return null;
  if (h.active + h.inactive + h.collapsed !== h.launches) return null;
  if (h.totalPrior != null && (!Number.isInteger(h.totalPrior) || h.totalPrior < 0)) return null;
  if (h.rawPrior != null && (!Number.isInteger(h.rawPrior) || h.rawPrior < 0)) return null;
  return h;
}

/**
 * How a launch outcome is judged — shown wherever the deployer chip appears so
 * the tiers are never a black box. Mirrors backend/src/services/deployerScore.ts
 * (DEPLOYER_SCORE_CRITERIA); keep the two in sync.
 */
export const DEPLOYER_CHIP_CRITERIA =
  "Counted from this deployer's PRIOR tokens on Robinhood Chain — the current one is excluded, so a launch never vouches for itself. " +
  "Collapsed = price fell ≥95% from its peak AND the token looks dead (no trades for 7 days, or under $100 of liquidity). " +
  "Inactive = no trades for 14 days without a price collapse. " +
  "Tokens under 7 days old count only once they collapse or outlive that window — a fresh sibling launch proves nothing. " +
  "A read of on-chain outcomes only — not an identity or intent claim.";

/**
 * Chip face + tone. The collapsed count leads the label ("4/12 collapsed") so
 * a cramped card can never truncate away the safety-critical half; the tier
 * only picks the tone. Coverage is honest about the backfill: while the
 * outcome job has scored fewer prior tokens than the deployer actually has,
 * partial data can only UNDERSTATE collapses — so collapses show as a "≥N"
 * floor, and a clean record ("0/N collapsed", the only positive-toned face)
 * is claimed only once every prior token is scored. No provable claim → null.
 */
export function deployerChip(h: DeployerHistory | null): { label: string; tone: "muted" | "positive" | "heat"; title: string } | null {
  if (!h) return null;
  const covered = h.totalPrior != null && h.launches >= h.totalPrior;
  // The empty-record faces additionally require launches === 0: a diverged
  // aggregation can hand us totalPrior 0 WITH judged counts (the summary and
  // population reads key off different tables), and that shape must fall
  // through to the counts face — "1st launch" while collapses ride in the
  // same object is the one lie this function exists to prevent.
  if (covered && h.totalPrior === 0 && h.launches === 0) {
    if (!h.rawPrior) {
      return {
        label: "1st launch",
        tone: "muted",
        title: `This deployer's first token launch on Robinhood Chain — no prior record to judge. ${DEPLOYER_CHIP_CRITERIA}`,
      };
    }
    // Priors exist but every one is too young to judge — the launch-spam
    // shape. Say that, never "1st launch".
    return {
      label: `${h.rawPrior} prior · too new`,
      tone: "muted",
      title: `This deployer has ${h.rawPrior} earlier token${h.rawPrior === 1 ? "" : "s"}, all under 7 days old — too new to have proven anything either way. ${DEPLOYER_CHIP_CRITERIA}`,
    };
  }
  const spread = `${h.active} active, ${h.inactive} inactive, ${h.collapsed} collapsed`;
  if (!covered) {
    if (h.collapsed === 0) return null;
    const scope =
      h.totalPrior != null
        ? `${h.launches} of this deployer's ${h.totalPrior} judgeable prior tokens scored so far`
        : `${h.launches} of this deployer's prior tokens scored so far`;
    return {
      label: `≥${h.collapsed} collapsed`,
      tone: h.tier === "high-risk" ? "heat" : "muted",
      title: `${scope}: ${spread}. Scoring is still catching up, which can only UNDERCOUNT collapses — the real number is at least this. ${DEPLOYER_CHIP_CRITERIA}`,
    };
  }
  return {
    label: `${h.collapsed}/${h.launches} collapsed`,
    tone: h.collapsed === 0 && h.tier === "established" ? "positive" : h.tier === "high-risk" ? "heat" : "muted",
    title: `All ${h.launches} of this deployer's judgeable prior token${h.launches === 1 ? "" : "s"} scored: ${spread}. ${DEPLOYER_CHIP_CRITERIA}`,
  };
}

/* ─── Detection receipt (backend/src/services/launchReceipts.ts) ─── */

/**
 * How fast we saw this launch: whole seconds from the block to our own first
 * write, as computed and filtered server-side. Null means we have no honest
 * receipt (row predates receipts, clock disagreement, or a catch-up write) —
 * and a missing receipt renders nothing rather than a guess.
 */
export function launchIndexLatencySec(launch: Launch): number | null {
  const v = (launch as Record<string, unknown>).index_latency_sec;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  return Math.round(v);
}

/**
 * Published with the receipt wherever it appears. Whole seconds only: block
 * timestamps carry one-second granularity, so a decimal would claim precision
 * the chain does not give us.
 */
export const LAUNCH_RECEIPT_EXPLAINER =
  "Time from this launch's block to the moment our own indexer wrote it to the database — " +
  "we run the node and the indexer, so this is measured, not estimated. " +
  "Includes the confirmation wait we take deliberately (correctness over a raced number). " +
  "Shown in whole seconds because block timestamps are second-granular, and never backfilled: " +
  "launches indexed before we started recording this carry no number at all.";

/** Chip face + tooltip for a launch's detection receipt, or null when unproven. */
export function launchReceiptChip(launch: Launch): { label: string; title: string } | null {
  const sec = launchIndexLatencySec(launch);
  if (sec === null) return null;
  return {
    label: `indexed ${sec}s`,
    title: `Indexed ${sec} second${sec === 1 ? "" : "s"} after its block. ${LAUNCH_RECEIPT_EXPLAINER}`,
  };
}

/* ─── Status vocabulary — shared with PairTable's LaunchpadBadge ─── */

export function isLaunchLive(launch: Launch): boolean {
  const s = launch.sale_status?.toLowerCase();
  return s === "ongoing" || s === "active" || s === "live";
}

export function statusLabel(s: string | null | undefined): string {
  if (!s) return EM_DASH;
  const l = s.toLowerCase();
  if (l === "ongoing" || l === "active" || l === "live") return "Live";
  if (l === "finished") return "Graduated";
  if (l === "upcoming") return "Upcoming";
  return s;
}

/** Launchpad state → market voice: live bonding speaks heat, graduated speaks
 *  positive (same vocabulary as PairTable's LaunchpadBadge). */
export function statusTone(s: string | null | undefined): string {
  const l = s?.toLowerCase();
  if (l === "ongoing" || l === "active" || l === "live") return "bg-heat/[0.12] text-heat";
  if (l === "finished") return "bg-positive/[0.12] text-positive-text";
  return "bg-muted/40 text-muted-foreground";
}

/* ─── Formatting ─── */

export function formatEth(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return EM_DASH;
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return n.toFixed(3);
  if (n >= 0.0001) return n.toFixed(4);
  return n.toFixed(6);
}
