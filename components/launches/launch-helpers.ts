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
  launches: number;
  active: number;
  inactive: number;
  collapsed: number;
  firstLaunchTs: number;
}

const DEPLOYER_TIERS = new Set(["first-launch", "established", "mixed", "high-risk"]);

/**
 * The deployer's PRIOR record riding on the DTO as `deployer_history` (the
 * card's own token already subtracted server-side). Null when the backend has
 * not scored anything for this deployer yet — callers render no chip rather
 * than guessing.
 */
export function launchDeployerHistory(launch: Launch): DeployerHistory | null {
  const h = (launch as Record<string, unknown>).deployer_history as DeployerHistory | null | undefined;
  if (!h || typeof h !== "object") return null;
  if (!DEPLOYER_TIERS.has(h.tier)) return null;
  if (![h.launches, h.active, h.inactive, h.collapsed].every((n) => Number.isFinite(n) && n >= 0)) return null;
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
  "A read of on-chain outcomes only — not an identity or intent claim.";

/**
 * Chip face + tone per tier. Counts speak for themselves ("3 prior · 2
 * collapsed"); the tier only picks the tone. Returns null when there is no
 * history to speak about.
 */
export function deployerChip(h: DeployerHistory | null): { label: string; tone: "muted" | "positive" | "heat"; title: string } | null {
  if (!h) return null;
  if (h.tier === "first-launch" || h.launches === 0) {
    return {
      label: "1st launch",
      tone: "muted",
      title: `First token we have scored from this deployer — no prior record to judge. ${DEPLOYER_CHIP_CRITERIA}`,
    };
  }
  const prior = `${h.launches} prior`;
  if (h.collapsed === 0) {
    return {
      label: `${prior} · 0 collapsed`,
      tone: h.tier === "established" ? "positive" : "muted",
      title: `This deployer has ${h.launches} earlier scored token${h.launches === 1 ? "" : "s"}: ${h.active} active, ${h.inactive} inactive, none collapsed. ${DEPLOYER_CHIP_CRITERIA}`,
    };
  }
  return {
    label: `${prior} · ${h.collapsed} collapsed`,
    tone: h.tier === "high-risk" ? "heat" : "muted",
    title: `This deployer has ${h.launches} earlier scored token${h.launches === 1 ? "" : "s"}: ${h.active} active, ${h.inactive} inactive, ${h.collapsed} collapsed. ${DEPLOYER_CHIP_CRITERIA}`,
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
