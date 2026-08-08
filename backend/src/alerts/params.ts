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
  CONDITION_TOKEN_PRICE_CROSS,
  CONDITION_TOKEN_WHALE_TRADE,
  CONDITION_WALLET_ANY_TX,
} from "./AlertsEvaluator";

/** v1 condition keys, in build order (spec §5). */
export const ALERT_CONDITIONS = [
  CONDITION_WALLET_ANY_TX,
  CONDITION_TOKEN_WHALE_TRADE,
  CONDITION_TOKEN_PRICE_CROSS,
] as const;

/** What each condition watches — drives target validation. */
const CONDITION_TARGET_TYPE: Record<string, AlertTargetType> = {
  [CONDITION_WALLET_ANY_TX]: "WALLET",
  [CONDITION_TOKEN_WHALE_TRADE]: "TOKEN",
  [CONDITION_TOKEN_PRICE_CROSS]: "TOKEN",
};

/** Ceiling for user-set cooldowns (7 days). The repository clamps the FLOOR. */
export const ALERT_COOLDOWN_MAX_SEC = 7 * 24 * 60 * 60;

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
    default:
      return invalid(`unknown condition: ${condition}`);
  }
}

/**
 * Validate a rule's watched address for its condition. WALLET and TOKEN
 * conditions both require a checksum-valid address; the stored form is
 * lowercase (matching the repositories and the evaluator's probes).
 */
export function validateAlertTarget(condition: string, target: unknown): AlertTargetResult {
  const targetType = CONDITION_TARGET_TYPE[condition];
  if (!targetType) return invalid(`unknown condition: ${condition}`);
  if (typeof target !== "string" || !isChecksumAddress(target)) {
    return invalid(`target must be a valid ${targetType.toLowerCase()} address (bad checksum?)`);
  }
  return { ok: true, targetType, target: target.toLowerCase() };
}
