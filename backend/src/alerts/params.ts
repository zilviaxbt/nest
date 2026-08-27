/**
 * Nest Alerts — server-side validation of rule params/targets, applied where
 * rules are created or patched (the /api/alerts router) so a malformed rule
 * can never reach storage however the request arrived.
 *
 * MIRROR of lib/alerts-shared/schemas.ts (the BFF's zod schemas). The backend
 * package has no zod dependency, so the rules are duplicated here rather than
 * imported — spec §5's "else duplicate with a parity test": params.test.ts
 * pins the same accept/reject fixtures on both sides' semantics, so a drift
 * between the two breaks a test gate, not production.
 */

import { getAddress } from "ethers";

import type { AlertTargetType } from "../types";
import {
  ALERT_LAUNCH_PATTERN_MAX_LEN,
  CONDITION_LAUNCH_BY_DEPLOYER,
  CONDITION_LAUNCH_BY_TIER,
  CONDITION_LAUNCH_NAME_MATCH,
  CONDITION_NFT_SALE_OVER,
  CONDITION_NFT_TOKEN_SALE,
  CONDITION_TOKEN_PRICE_CROSS,
  CONDITION_TOKEN_WHALE_TRADE,
  CONDITION_WALLET_ANY_TX,
  CONDITION_WALLET_TRADE,
} from "./AlertsEvaluator";
import {
  CONDITION_NFT_FLOOR_LEVEL,
  CONDITION_TOKEN_PCT_MOVE,
  CONDITION_TOKEN_VOLUME,
} from "./SnapshotWatcher";

/** uint256's decimal form is at most 78 digits (shared-side mirror). */
export const ALERT_NFT_TOKEN_ID_MAX_LEN = 78;

export { ALERT_LAUNCH_PATTERN_MAX_LEN };

/** Condition keys, in build order (spec §5 + §launch-alerts). */
export const ALERT_CONDITIONS = [
  CONDITION_WALLET_ANY_TX,
  CONDITION_WALLET_TRADE,
  CONDITION_TOKEN_WHALE_TRADE,
  CONDITION_TOKEN_PRICE_CROSS,
  CONDITION_TOKEN_PCT_MOVE,
  CONDITION_TOKEN_VOLUME,
  CONDITION_LAUNCH_NAME_MATCH,
  CONDITION_LAUNCH_BY_DEPLOYER,
  CONDITION_LAUNCH_BY_TIER,
  CONDITION_NFT_FLOOR_LEVEL,
  CONDITION_NFT_SALE_OVER,
  CONDITION_NFT_TOKEN_SALE,
] as const;

/** What each condition watches — drives target validation. */
const CONDITION_TARGET_TYPE: Record<string, AlertTargetType> = {
  [CONDITION_WALLET_ANY_TX]: "WALLET",
  // Follow-a-trader: swaps-only (never plain transfers) by the watched wallet.
  [CONDITION_WALLET_TRADE]: "WALLET",
  [CONDITION_TOKEN_WHALE_TRADE]: "TOKEN",
  [CONDITION_TOKEN_PRICE_CROSS]: "TOKEN",
  [CONDITION_TOKEN_PCT_MOVE]: "TOKEN",
  [CONDITION_TOKEN_VOLUME]: "TOKEN",
  // Name-kind launch rules watch EVERY launch (matched in memory per window),
  // so they are GLOBAL — target '' in storage. Deployer-kind rules watch a
  // wallet and ride the same batched target probe as WALLET_ANY_TX.
  [CONDITION_LAUNCH_NAME_MATCH]: "GLOBAL",
  [CONDITION_LAUNCH_BY_DEPLOYER]: "WALLET",
  // Tier rules watch EVERY launch, matched by judged deployer tier — GLOBAL.
  [CONDITION_LAUNCH_BY_TIER]: "GLOBAL",
  // NFT rules watch a COLLECTION CONTRACT — an address like any token's, so
  // they ride the TOKEN target type (the condition key carries the semantics).
  [CONDITION_NFT_FLOOR_LEVEL]: "TOKEN",
  [CONDITION_NFT_SALE_OVER]: "TOKEN",
  [CONDITION_NFT_TOKEN_SALE]: "TOKEN",
};

/** Ceiling for user-set cooldowns (7 days). The repository clamps the FLOOR. */
export const ALERT_COOLDOWN_MAX_SEC = 7 * 24 * 60 * 60;

/**
 * Ceiling for a rule's display label. "CASHCAT / WETH" is the shape this holds;
 * 64 characters is generous for a pair name and far too short to be prose.
 */
export const ALERT_LABEL_MAX_LEN = 64;

/**
 * Characters stripped from a label before storage: C0/C1 controls, zero-width
 * and bidirectional-override marks. It is display text supplied by whoever
 * created the rule and rendered back into a list of other rules, so it must not
 * be able to carry line breaks, invisible padding, or an RTL override that
 * rewrites the row around it.
 */
const LABEL_STRIP_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f], // C0 controls — newlines, tabs, NUL
  [0x7f, 0x9f], // DEL and the C1 controls
  [0x200b, 0x200f], // zero-width space/joiners + LTR/RTL marks
  [0x202a, 0x202e], // bidi embeddings and OVERRIDES
  [0x2060, 0x2064], // word joiner + invisible operators
  [0x2066, 0x2069], // bidi isolates
  [0xfeff, 0xfeff], // BOM / zero-width no-break space
];

/** True for a code point a label may not carry (see LABEL_STRIP_RANGES). */
function isStrippedLabelChar(code: number): boolean {
  return LABEL_STRIP_RANGES.some(([lo, hi]) => code >= lo && code <= hi);
}

/**
 * Normalize a user-supplied label: drop the characters above, collapse runs of
 * whitespace, trim, and cut to {@link ALERT_LABEL_MAX_LEN}. Empty (or
 * absent/null) means NO label — the reader shows the address rather than an
 * empty string pretending to be a name.
 *
 * MIRROR of scrubAlertLabel in lib/alerts-shared/schemas.ts; the parity
 * fixtures in both test files pin the identical result for every input.
 */
export function scrubAlertLabel(value: string): string | null {
  // Spread iterates CODE POINTS, so an emoji or any astral character survives
  // whole instead of losing half a surrogate pair to the filter.
  const kept = [...value].filter((ch) => !isStrippedLabelChar(ch.codePointAt(0) ?? 0));
  const cleaned = kept.join("").replace(/\s+/g, " ").trim();
  const capped = [...cleaned].slice(0, ALERT_LABEL_MAX_LEN).join("").trim();
  return capped.length > 0 ? capped : null;
}

export type AlertLabelResult = { ok: true; label: string | null } | { ok: false; error: string };

/**
 * Validate an optional label off a request body. Absent and null both mean "no
 * label"; anything that is not a string is a refusal rather than a coercion —
 * a number stringified into a name is a guess.
 */
export function validateAlertLabel(raw: unknown): AlertLabelResult {
  if (raw === undefined || raw === null) return { ok: true, label: null };
  if (typeof raw !== "string") return { ok: false, error: "label: must be a string" };
  return { ok: true, label: scrubAlertLabel(raw) };
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * EIP-55 validity, identical to the shared lib's rule: all-lowercase hex is
 * accepted (no checksum encoded); mixed-case must match its checksum exactly.
 */
export function isChecksumAddress(value: string): boolean {
  if (!ADDRESS_RE.test(value)) return false;
  const hex = value.slice(2);
  if (hex === hex.toLowerCase()) return true;
  try {
    return getAddress(value.toLowerCase()) === value;
  } catch {
    return false;
  }
}

/**
 * Owner is DATA, never proof of identity (the API gate may be open) — but it
 * must be a real address, normalized to its checksummed form so every write
 * and read for a wallet lands on one exact string.
 */
export function normalizeOwner(value: unknown): string | null {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) return null;
  try {
    return getAddress(value.toLowerCase());
  } catch {
    return null;
  }
}

export type AlertParamsResult =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; error: string };

export type AlertTargetResult =
  | { ok: true; targetType: AlertTargetType; target: string }
  | { ok: false; error: string };

function invalid(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  params: Record<string, unknown>,
  known: readonly string[],
): string | null {
  for (const key of Object.keys(params)) {
    if (!known.includes(key)) return `params.${key}: unrecognized key`;
  }
  return null;
}

/**
 * Validate (and normalize — defaults applied, unknown keys rejected) a rule's
 * params for its condition. Returns the exact object to store.
 */
export function validateAlertParams(condition: string, raw: unknown): AlertParamsResult {
  const params = raw ?? {};
  if (!isPlainObject(params)) return invalid("params must be an object");

  switch (condition) {
    case CONDITION_WALLET_ANY_TX: {
      const unknown = rejectUnknownKeys(params, []);
      if (unknown) return invalid(unknown);
      return { ok: true, params: {} };
    }
    case CONDITION_WALLET_TRADE: {
      // Parameterless like WALLET_ANY_TX — the wallet IS the rule.
      const unknown = rejectUnknownKeys(params, []);
      if (unknown) return invalid(unknown);
      return { ok: true, params: {} };
    }
    case CONDITION_TOKEN_WHALE_TRADE: {
      const unknown = rejectUnknownKeys(params, ["minUsd", "side"]);
      if (unknown) return invalid(unknown);
      const minUsd = params.minUsd;
      if (typeof minUsd !== "number" || !Number.isFinite(minUsd) || minUsd <= 0) {
        return invalid("params.minUsd: must be a positive number");
      }
      // `=== undefined`, not `??`: zod's .default() fires on undefined ONLY, so
      // `side: null` is a refusal on the shared side. A `??` here would have
      // quietly accepted it and stored "both" — the mirror must be exactly as
      // strict, never more forgiving. Pinned by the `side: null` parity fixture.
      const side = params.side === undefined ? "both" : params.side;
      if (side !== "buy" && side !== "sell" && side !== "both") {
        return invalid("params.side: must be buy, sell or both");
      }
      return { ok: true, params: { minUsd, side } };
    }
    case CONDITION_TOKEN_PRICE_CROSS: {
      const unknown = rejectUnknownKeys(params, ["threshold", "direction"]);
      if (unknown) return invalid(unknown);
      const threshold = params.threshold;
      if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) {
        return invalid("params.threshold: must be a positive number");
      }
      const direction = params.direction;
      if (direction !== "above" && direction !== "below") {
        return invalid("params.direction: must be above or below");
      }
      return { ok: true, params: { threshold, direction } };
    }
    case CONDITION_TOKEN_PCT_MOVE: {
      const unknown = rejectUnknownKeys(params, ["percent"]);
      if (unknown) return invalid(unknown);
      const percent = params.percent;
      // Percentage POINTS (25 = 25%), matched against |24h change|, so there is
      // no direction to configure — a dump is a move.
      if (typeof percent !== "number" || !Number.isFinite(percent) || percent <= 0) {
        return invalid("params.percent: must be a positive number");
      }
      return { ok: true, params: { percent } };
    }
    case CONDITION_TOKEN_VOLUME: {
      const unknown = rejectUnknownKeys(params, ["minUsd"]);
      if (unknown) return invalid(unknown);
      const minUsd = params.minUsd;
      if (typeof minUsd !== "number" || !Number.isFinite(minUsd) || minUsd <= 0) {
        return invalid("params.minUsd: must be a positive number");
      }
      return { ok: true, params: { minUsd } };
    }
    case CONDITION_LAUNCH_NAME_MATCH: {
      const unknown = rejectUnknownKeys(params, ["pattern", "matchOn"]);
      if (unknown) return invalid(unknown);
      // SAFETY (non-negotiable, enforced identically in the shared zod mirror):
      // the pattern is a case-insensitive SUBSTRING ONLY — no regex, no glob —
      // capped at ALERT_LAUNCH_PATTERN_MAX_LEN on the RAW string (the zod
      // .max() runs before the trim transform) and never empty/whitespace-only
      // (an empty pattern would match every launch on chain).
      const raw = params.pattern;
      if (typeof raw !== "string") return invalid("params.pattern: must be a string");
      if (raw.length > ALERT_LAUNCH_PATTERN_MAX_LEN) {
        return invalid(`params.pattern: at most ${ALERT_LAUNCH_PATTERN_MAX_LEN} characters`);
      }
      const pattern = raw.trim();
      if (pattern.length === 0) return invalid("params.pattern: must not be empty");
      // `=== undefined`, not `??` — same reason as TOKEN_WHALE_TRADE's side:
      // zod's .default() fires on undefined ONLY, so `matchOn: null` is a
      // refusal on the shared side and must be one here too.
      const matchOn = params.matchOn === undefined ? "both" : params.matchOn;
      if (matchOn !== "name" && matchOn !== "symbol" && matchOn !== "both") {
        return invalid("params.matchOn: must be name, symbol or both");
      }
      return { ok: true, params: { pattern, matchOn } };
    }
    case CONDITION_LAUNCH_BY_DEPLOYER: {
      // The deployer wallet is the rule's TARGET; the condition itself takes
      // no parameters.
      const unknown = rejectUnknownKeys(params, []);
      if (unknown) return invalid(unknown);
      return { ok: true, params: {} };
    }
    case CONDITION_LAUNCH_BY_TIER: {
      // SAFETY (enforced identically in the shared zod mirror): tiers is a
      // NON-EMPTY subset of the four published tier words, deduped, stored
      // sorted for stable display. An empty list would be a rule that can
      // never fire; unknown words would be claims we never make.
      const unknown = rejectUnknownKeys(params, ["tiers"]);
      if (unknown) return invalid(unknown);
      const raw = params.tiers;
      if (!Array.isArray(raw) || raw.length === 0) {
        return invalid("params.tiers: must be a non-empty array");
      }
      const allowed = ["first-launch", "established", "mixed", "high-risk"];
      const tiers = [...new Set(raw)];
      for (const t of tiers) {
        if (typeof t !== "string" || !allowed.includes(t)) {
          return invalid(`params.tiers: unknown tier ${String(t)}`);
        }
      }
      return { ok: true, params: { tiers: (tiers as string[]).sort() } };
    }
    case CONDITION_NFT_FLOOR_LEVEL: {
      const unknown = rejectUnknownKeys(params, ["thresholdNative", "direction"]);
      if (unknown) return invalid(unknown);
      const thresholdNative = params.thresholdNative;
      if (
        typeof thresholdNative !== "number" ||
        !Number.isFinite(thresholdNative) ||
        thresholdNative <= 0
      ) {
        return invalid("params.thresholdNative: must be a positive number");
      }
      // Direction is REQUIRED (no default): a floor alert without one is
      // ambiguous, and defaulting would guess which move the owner cares
      // about. The shared zod mirror is identically strict.
      const direction = params.direction;
      if (direction !== "above" && direction !== "below") {
        return invalid("params.direction: must be above or below");
      }
      return { ok: true, params: { thresholdNative, direction } };
    }
    case CONDITION_NFT_SALE_OVER: {
      const unknown = rejectUnknownKeys(params, ["minNative"]);
      if (unknown) return invalid(unknown);
      const minNative = params.minNative;
      if (typeof minNative !== "number" || !Number.isFinite(minNative) || minNative <= 0) {
        return invalid("params.minNative: must be a positive number");
      }
      return { ok: true, params: { minNative } };
    }
    case CONDITION_NFT_TOKEN_SALE: {
      // SAFETY (enforced identically in the shared zod mirror): the id is
      // DECIMAL DIGITS ONLY, non-empty, capped at uint256's 78-digit decimal
      // form, leading zeros stripped so the stored form matches
      // nft_sales.token_id exactly ("007" must match "7").
      const unknown = rejectUnknownKeys(params, ["tokenId"]);
      if (unknown) return invalid(unknown);
      const raw = params.tokenId;
      if (typeof raw !== "string") return invalid("params.tokenId: must be a string");
      if (raw.length === 0 || raw.length > ALERT_NFT_TOKEN_ID_MAX_LEN) {
        return invalid(`params.tokenId: 1-${ALERT_NFT_TOKEN_ID_MAX_LEN} decimal digits`);
      }
      if (!/^[0-9]+$/.test(raw)) return invalid("params.tokenId: must be a decimal token id");
      return { ok: true, params: { tokenId: raw.replace(/^0+(?=.)/, "") } };
    }
    default:
      return invalid(`unknown condition: ${condition}`);
  }
}

/**
 * Validate a rule's watched address for its condition. WALLET and TOKEN
 * conditions both require a checksum-valid address; the stored form is
 * lowercase (matching the repositories and the evaluator's probes). GLOBAL
 * conditions take NO target — absent/null/empty all normalize to the stored
 * '' and anything else is a refusal, never silently dropped.
 */
export function validateAlertTarget(condition: string, target: unknown): AlertTargetResult {
  const targetType = CONDITION_TARGET_TYPE[condition];
  if (!targetType) return invalid(`unknown condition: ${condition}`);
  if (targetType === "GLOBAL") {
    if (
      target === undefined ||
      target === null ||
      (typeof target === "string" && target.trim() === "")
    ) {
      return { ok: true, targetType, target: "" };
    }
    return invalid("target must be empty for a global condition");
  }
  if (typeof target !== "string" || !isChecksumAddress(target)) {
    return invalid(`target must be a valid ${targetType.toLowerCase()} address (bad checksum?)`);
  }
  return { ok: true, targetType, target: target.toLowerCase() };
}
