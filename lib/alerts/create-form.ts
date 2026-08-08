/**
 * Alerts Center — the create form's pure gating logic (app/notifications).
 *
 * Lifted out of the component so the refusals can be tested directly: this is
 * the module that decides whether "Create alert" is alive and, when it is not,
 * writes the honest 11px mono reason underneath it.
 *
 * The load-bearing rule is that the owner-law cap is SERVER data. Until
 * GET /api/alerts/rules lands, the page knows neither the count nor the cap, so
 * it renders EM_DASH for both and refuses to submit — a client-side guess ("0 of
 * 30") would show a wallet that is already at 30 rules an armed button whose
 * only correction is a 409 after the click.
 */

import type { AlertParamsResult, AlertTargetResult } from "@/lib/alerts-shared/schemas";
import { EM_DASH } from "@/lib/format";

/** The "N of 30" readout — EM_DASH per side until the server says otherwise. */
export function formatRuleCount(count: number | null, cap: number | null): string {
  return `${count ?? EM_DASH} of ${cap ?? EM_DASH}`;
}

export interface CreateRuleGate {
  /** The wallet's rule count, or null while GET /rules is in flight. */
  count: number | null;
  /** The owner-law cap, or null while GET /rules is in flight. */
  cap: number | null;
  /** Which address the chosen condition watches — shapes the empty-field ask. */
  targetType: "WALLET" | "TOKEN";
  /** The trimmed target field. */
  target: string;
  /** Semantic target validation, or null when the field is still empty. */
  targetCheck: AlertTargetResult | null;
  /** Semantic params validation for the chosen condition. */
  paramsCheck: AlertParamsResult;
}

/**
 * Why the submit button is dead, or null when it is live.
 *
 * Order is deliberate — it is the order the user can act on:
 *   1. unknown count (nothing the form says about capacity is true yet),
 *   2. at cap (no field edit can help; a rule has to go),
 *   3. the target field (empty, then invalid) — the form's first question,
 *   4. the params, which only matter once there is something to watch.
 */
export function createRuleBlockedReason(gate: CreateRuleGate): string | null {
  if (gate.count == null || gate.cap == null) {
    return "checking how many rules this wallet holds — one moment";
  }
  if (gate.count >= gate.cap) {
    return `${gate.count} of ${gate.cap} rules — delete one to free a slot`;
  }
  if (gate.target === "") {
    return gate.targetType === "WALLET"
      ? "paste the wallet address to watch"
      : "paste the token address to watch";
  }
  if (gate.targetCheck && !gate.targetCheck.ok) return gate.targetCheck.error;
  if (!gate.paramsCheck.ok) return gate.paramsCheck.error;
  return null;
}

/** How much of a rejected `?create=` value the page will echo back. */
export const REJECTED_TARGET_MAX = 24;

/**
 * A rejected `?create=` value, safe to render as page copy.
 *
 * The value is a stranger's string arriving in a link. React escapes it, so
 * there is no injection — but an unbounded, sentence-shaped value reads as the
 * app's own words when dropped into a sentence. Collapsing whitespace and
 * clamping the length forces it back into what it is: a short quoted token,
 * rendered in mono at the call site.
 */
export function truncateRejectedTarget(value: string, max = REJECTED_TARGET_MAX): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed === "") return EM_DASH;
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`;
}
