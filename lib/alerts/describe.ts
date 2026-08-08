/**
 * Alerts vocabulary — a rule's condition/params and a fired row's payload
 * rendered as plain words for the Alerts Center (app/notifications).
 *
 * Pure, DOM-free and unit-tested (describe.test.ts) because this is where the
 * page tells the user what it is watching: every sentence here is a claim, and
 * the house law is that an absent field renders EM_DASH and is NEVER guessed.
 * Concretely:
 *   - a missing/unrecognized `direction`, `side` or `crossedTo` prints EM_DASH
 *     in its slot rather than defaulting to "above"/"both" (a default here is
 *     the UI asserting a rule the backend never stored);
 *   - a field that only shapes a VERB (which way a transfer moved) collapses to
 *     a neutral verb that asserts nothing ("moved", "took part in") — it never
 *     picks a direction;
 *   - an unknown condition key is a newer backend than this build, so it prints
 *     the raw key instead of inventing a sentence for it.
 */

import type { AlertNotificationDto, AlertRuleDto } from "@/lib/alerts-shared/types";
import { formatAmount, formatNative, NATIVE_SYMBOL } from "@/lib/explorer/format";
import { EM_DASH, formatUsdCompact, formatUsdPriceShort } from "@/lib/format";

/* ── Labels ──────────────────────────────────────────────────────────── */

/** Condition key → the words the page uses for it. */
export const CONDITION_LABEL: Record<string, string> = {
  WALLET_ANY_TX: "Wallet activity",
  TOKEN_WHALE_TRADE: "Whale trade",
  TOKEN_PRICE_CROSS: "Price cross",
};

/** The label for a condition — the raw key when this build doesn't know it. */
export function conditionLabel(condition: string): string {
  return CONDITION_LABEL[condition] ?? condition;
}

/* ── Param readers ───────────────────────────────────────────────────── */

/** A finite number under `key`, or null — a non-number is absent, not zero. */
export function numParam(params: Record<string, unknown>, key: string): number | null {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A string under `key`, or null. */
export function strParam(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  return typeof value === "string" ? value : null;
}

/** One of `allowed`, or null — an unrecognized value is absent, not a default. */
function enumParam<T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | null {
  const value = strParam(params, key);
  return value != null && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

/* ── Rules ───────────────────────────────────────────────────────────── */

const WHALE_SIDE_TEXT = {
  buy: "Buys",
  sell: "Sells",
  both: "Buys and sells",
} as const;

const WHALE_SIDES = ["buy", "sell", "both"] as const;
const CROSS_DIRECTIONS = ["above", "below"] as const;

/** What a rule is condition/params-wise, minus everything else on the DTO. */
export type DescribableRule = Pick<AlertRuleDto, "condition" | "params">;

/** A rule's condition in plain words — what it watches for, not its key. */
export function describeRule(rule: DescribableRule): string {
  const params = rule.params ?? {};
  switch (rule.condition) {
    case "WALLET_ANY_TX":
      return "Any transaction touching this wallet";
    case "TOKEN_WHALE_TRADE": {
      const minUsd = numParam(params, "minUsd");
      const side = enumParam(params, "side", WHALE_SIDES);
      // No default side: "Buys and sells" IS `both`, so falling back to it
      // would be indistinguishable from a rule that really stored `both`.
      const sideText = side == null ? EM_DASH : WHALE_SIDE_TEXT[side];
      return `${sideText} of ${minUsd == null ? EM_DASH : formatUsdCompact(minUsd)} or more`;
    }
    case "TOKEN_PRICE_CROSS": {
      const threshold = numParam(params, "threshold");
      const direction = enumParam(params, "direction", CROSS_DIRECTIONS) ?? EM_DASH;
      return `Price crosses ${direction} ${
        threshold == null ? EM_DASH : formatUsdPriceShort(threshold)
      }`;
    }
    default:
      // An unknown condition is a newer backend than this build — say the key
      // rather than invent a sentence for it.
      return rule.condition;
  }
}

/* ── Fired rows ──────────────────────────────────────────────────────── */

/** A fired row's condition + payload; the payload may be missing entirely. */
export interface DescribableNotification {
  condition: AlertNotificationDto["condition"];
  payload?: Record<string, unknown> | null;
}

/** One fired row in plain words. */
export function describeNotification(notification: DescribableNotification): string {
  const p = notification.payload ?? {};
  const stream = strParam(p, "stream");
  const amountUsd = numParam(p, "amountUsd");
  const priceUsd = numParam(p, "priceUsd");

  switch (notification.condition) {
    case "WALLET_ANY_TX": {
      if (stream === "swaps") {
        // The evaluator writes sender|recipient; anything else leaves the
        // wallet's side of the swap unstated rather than picked for it.
        const direction = enumParam(p, "direction", ["sender", "recipient"] as const);
        const asWho =
          direction === "recipient"
            ? "received a swap"
            : direction === "sender"
              ? "sent a swap"
              : "took part in a swap";
        return amountUsd == null
          ? `Watched wallet ${asWho}`
          : `Watched wallet ${asWho} worth ${formatUsdCompact(amountUsd)}`;
      }
      if (stream === "token_transfers") {
        const symbol = strParam(p, "symbol") ?? EM_DASH;
        const decimals = numParam(p, "decimals");
        const amount = strParam(p, "amount");
        const size = amount ? formatAmount(amount, decimals) : EM_DASH;
        return `Watched wallet ${transferVerb(p)} ${size} ${symbol}`;
      }
      if (stream === "native_transfers") {
        const value = strParam(p, "value");
        const size = value ? formatNative(value, NATIVE_SYMBOL) : EM_DASH;
        return `Watched wallet ${transferVerb(p)} ${size}`;
      }
      return "Watched wallet moved";
    }
    case "TOKEN_WHALE_TRADE": {
      // "Trade" claims neither side — it is the neutral noun, not a default.
      const side = enumParam(p, "side", ["buy", "sell"] as const);
      const verb = side === "buy" ? "Buy" : side === "sell" ? "Sell" : "Trade";
      const size = amountUsd == null ? EM_DASH : formatUsdCompact(amountUsd);
      const at = priceUsd == null ? "" : ` at ${formatUsdPriceShort(priceUsd)}`;
      return `${verb} of ${size}${at}`;
    }
    case "TOKEN_PRICE_CROSS": {
      const crossedTo = enumParam(p, "crossedTo", CROSS_DIRECTIONS) ?? EM_DASH;
      const threshold = numParam(p, "threshold");
      const level = threshold == null ? EM_DASH : formatUsdPriceShort(threshold);
      const now = priceUsd == null ? EM_DASH : formatUsdPriceShort(priceUsd);
      // Separator is a middle dot, not a dash: the dashes in this sentence are
      // data (absent fields) and must not be confused with punctuation.
      return `Price crossed ${crossedTo} ${level} · traded at ${now}`;
    }
    default:
      return notification.condition;
  }
}

/** out → sent, in → received, unknown → a verb that picks no direction. */
function transferVerb(payload: Record<string, unknown>): string {
  const direction = enumParam(payload, "direction", ["in", "out"] as const);
  if (direction === "out") return "sent";
  if (direction === "in") return "received";
  return "moved";
}
