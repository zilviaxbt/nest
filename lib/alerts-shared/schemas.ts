/**
 * Nest Alerts — shared validation for the BFF (and later the create-flow UI).
 *
 * One zod schema per condition (docs/nest-alerts-architecture.md §5) plus the
 * rule create/patch request schemas. The backend re-validates with a zod-free
 * mirror (backend/src/alerts/params.ts — the backend package deliberately has
 * no zod dependency); the two must move together, and the backend's tests pin
 * the same accept/reject fixtures so drift breaks a gate, not production.
 *
 * Deliberately absent: any `channels` field. v1 delivery is inbox-only
 * ("every control is real or absent"); email/SMS arrive as an additive change.
 */

import { getAddress } from "viem";
import { z } from "zod";

// -------------------------------- conditions ---------------------------------

/** v1 condition keys, in build order (spec §5). */
export const ALERT_CONDITIONS = [
  "WALLET_ANY_TX",
  "TOKEN_WHALE_TRADE",
  "TOKEN_PRICE_CROSS",
] as const;

export type AlertConditionKey = (typeof ALERT_CONDITIONS)[number];

/** What each condition watches — drives target validation and the UI picker. */
export const ALERT_CONDITION_TARGET_TYPE: Record<AlertConditionKey, "WALLET" | "TOKEN"> = {
  WALLET_ANY_TX: "WALLET",
  TOKEN_WHALE_TRADE: "TOKEN",
  TOKEN_PRICE_CROSS: "TOKEN",
};

/** Ceiling for user-set cooldowns (7 days). The backend clamps the FLOOR. */
export const ALERT_COOLDOWN_MAX_SEC = 7 * 24 * 60 * 60;

// ------------------------------ address checks -------------------------------

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * EIP-55 validity: all-lowercase hex carries no checksum and is accepted;
 * mixed-case must match its checksum exactly. (All-uppercase hex is rejected —
 * it is mixed-case that matches no checksum.) The backend mirror implements
 * the identical rule via ethers.
 */
export function isChecksumAddress(value: string): boolean {
  if (!ADDRESS_RE.test(value)) return false;
  const hex = value.slice(2);
  if (hex === hex.toLowerCase()) return true;
  try {
    return getAddress(value.toLowerCase() as `0x${string}`) === value;
  } catch {
    return false;
  }
}

export const alertAddressSchema = z
  .string()
  .refine(isChecksumAddress, "must be a valid address (bad checksum?)");

// ----------------------------- per-condition params --------------------------

/** WALLET_ANY_TX carries no parameters. */
export const walletAnyTxParamsSchema = z.object({}).strict();

export const tokenWhaleTradeParamsSchema = z
  .object({
    /** USD size floor a trade must clear. */
    minUsd: z.number().finite().positive(),
    /**
     * Trade side relative to the watched token. `.default()` fires on undefined
     * ONLY — an explicit `side: null` is a refusal, and the backend mirror
     * checks `=== undefined` for exactly that reason (parity fixture in both
     * test files).
     */
    side: z.enum(["buy", "sell", "both"]).default("both"),
  })
  .strict();

export const tokenPriceCrossParamsSchema = z
  .object({
    /** USD price the token must cross. */
    threshold: z.number().finite().positive(),
    /** Fire only when the price crosses TO this side. */
    direction: z.enum(["above", "below"]),
  })
  .strict();

export type TokenWhaleTradeParams = z.infer<typeof tokenWhaleTradeParamsSchema>;
export type TokenPriceCrossParams = z.infer<typeof tokenPriceCrossParamsSchema>;

const PARAMS_SCHEMA_BY_CONDITION: Record<AlertConditionKey, z.ZodTypeAny> = {
  WALLET_ANY_TX: walletAnyTxParamsSchema,
  TOKEN_WHALE_TRADE: tokenWhaleTradeParamsSchema,
  TOKEN_PRICE_CROSS: tokenPriceCrossParamsSchema,
};

export type AlertParamsResult =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validate (and normalize — defaults applied, unknown keys rejected) the
 * params object for a condition. Returns the value to store.
 */
export function validateAlertParams(condition: string, params: unknown): AlertParamsResult {
  const schema = PARAMS_SCHEMA_BY_CONDITION[condition as AlertConditionKey];
  if (!schema) return { ok: false, error: `unknown condition: ${condition}` };
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".");
    return { ok: false, error: `params${path ? `.${path}` : ""}: ${issue?.message ?? "invalid"}` };
  }
  return { ok: true, params: parsed.data as Record<string, unknown> };
}

export type AlertTargetResult =
  | { ok: true; targetType: "WALLET" | "TOKEN"; target: string }
  | { ok: false; error: string };

/**
 * Validate a rule's watched address for its condition. WALLET and TOKEN
 * conditions both require a checksum-valid address; the stored form is
 * lowercase (matching the repositories and the evaluator's probes).
 */
export function validateAlertTarget(condition: string, target: unknown): AlertTargetResult {
  const targetType = ALERT_CONDITION_TARGET_TYPE[condition as AlertConditionKey];
  if (!targetType) return { ok: false, error: `unknown condition: ${condition}` };
  if (typeof target !== "string" || !isChecksumAddress(target)) {
    return {
      ok: false,
      error: `target must be a valid ${targetType.toLowerCase()} address (bad checksum?)`,
    };
  }
  return { ok: true, targetType, target: target.toLowerCase() };
}

// ------------------------------ request schemas ------------------------------

/**
 * POST /api/alerts/rules body. Structural only — `target` and `params` get
 * their semantic validation via {@link validateAlertTarget} /
 * {@link validateAlertParams} in the route (and again backend-side).
 */
export const alertRuleCreateSchema = z
  .object({
    owner: alertAddressSchema,
    condition: z.enum(ALERT_CONDITIONS),
    target: z.string().min(1).max(64),
    params: z.record(z.unknown()).default({}),
    cooldownSec: z.number().int().min(0).max(ALERT_COOLDOWN_MAX_SEC).optional(),
    oneShot: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export type AlertRuleCreateBody = z.infer<typeof alertRuleCreateSchema>;

/**
 * PATCH /api/alerts/rules/:id body. `params` is validated against the STORED
 * rule's condition backend-side (the BFF doesn't hold the rule).
 */
export const alertRulePatchSchema = z
  .object({
    owner: alertAddressSchema,
    params: z.record(z.unknown()).optional(),
    enabled: z.boolean().optional(),
    oneShot: z.boolean().optional(),
    cooldownSec: z.number().int().min(0).max(ALERT_COOLDOWN_MAX_SEC).optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.params !== undefined ||
      v.enabled !== undefined ||
      v.oneShot !== undefined ||
      v.cooldownSec !== undefined,
    { message: "patch must change at least one field" },
  );

export type AlertRulePatchBody = z.infer<typeof alertRulePatchSchema>;

/** POST /api/alerts/inbox/read body (owner is stamped from the session). */
export const alertInboxReadSchema = z
  .object({
    ids: z.array(z.number().int().positive()).min(1).max(500).optional(),
    all: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.all === true || (v.ids?.length ?? 0) > 0, {
    message: "pass ids or all:true",
  });

export type AlertInboxReadBody = z.infer<typeof alertInboxReadSchema>;
