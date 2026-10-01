/**
 * Nest Alerts — shared validation for the BFF (and later the create-flow UI).
 *
 * One zod schema per condition (docs/nest-alerts-architecture.md §5) plus the
 * rule create/patch request schemas. The backend re-validates with a zod-free
 * mirror (backend/src/alerts/params.ts — the backend package deliberately has
 * no zod dependency); the two must move together, and the backend's tests pin
 * the same accept/reject fixtures so drift breaks a gate, not production.
 *
 * Deliberately absent: any `channels` field on a rule. External delivery
 * (Telegram/Discord) is contact-driven — a linked, enabled contact receives
 * every fire of its wallet — so no rule control exists for it in v1. The
 * contact schemas at the bottom of this file validate the linking requests.
 */

import { getAddress } from "viem";
import { z } from "zod";

// -------------------------------- conditions ---------------------------------

/** Condition keys, in build order (spec §5 + §launch-alerts). */
export const ALERT_CONDITIONS = [
  "WALLET_ANY_TX",
  "WALLET_TRADE",
  "TOKEN_WHALE_TRADE",
  "TOKEN_PRICE_CROSS",
  "TOKEN_PCT_MOVE",
  "TOKEN_VOLUME",
  "LAUNCH_NAME_MATCH",
  "LAUNCH_BY_DEPLOYER",
  "LAUNCH_BY_DEPLOYER_TIER",
  "NFT_FLOOR_LEVEL",
  "NFT_SALE_OVER",
  "NFT_TOKEN_SALE",
] as const;

export type AlertConditionKey = (typeof ALERT_CONDITIONS)[number];

/** A target type a condition can declare. */
export type AlertConditionTargetType = "WALLET" | "TOKEN" | "GLOBAL";

/** What each condition watches — drives target validation and the UI picker. */
export const ALERT_CONDITION_TARGET_TYPE: Record<AlertConditionKey, AlertConditionTargetType> = {
  WALLET_ANY_TX: "WALLET",
  // Follow-a-trader: swaps-only (never plain transfers) by the watched wallet.
  WALLET_TRADE: "WALLET",
  TOKEN_WHALE_TRADE: "TOKEN",
  TOKEN_PRICE_CROSS: "TOKEN",
  TOKEN_PCT_MOVE: "TOKEN",
  TOKEN_VOLUME: "TOKEN",
  // Name-kind launch rules watch EVERY launch (matched in memory server-side),
  // so they are GLOBAL — target '' in storage. Deployer-kind rules watch a
  // wallet, riding the same batched target probe as WALLET_ANY_TX.
  LAUNCH_NAME_MATCH: "GLOBAL",
  LAUNCH_BY_DEPLOYER: "WALLET",
  // Tier rules watch EVERY launch, matched by judged deployer tier — GLOBAL.
  LAUNCH_BY_DEPLOYER_TIER: "GLOBAL",
  // NFT rules watch a COLLECTION CONTRACT — an address like any token's, so
  // they ride the TOKEN target type (storage enum unchanged; the condition
  // key carries the NFT semantics).
  NFT_FLOOR_LEVEL: "TOKEN",
  NFT_SALE_OVER: "TOKEN",
  NFT_TOKEN_SALE: "TOKEN",
};

/** Ceiling for user-set cooldowns (7 days). The backend clamps the FLOOR. */
export const ALERT_COOLDOWN_MAX_SEC = 7 * 24 * 60 * 60;

// -------------------------------- display label ------------------------------

/**
 * Ceiling for a rule's display label. "CASHCAT / WETH" is the shape it holds;
 * 64 characters is generous for a pair name and far too short to be prose.
 */
export const ALERT_LABEL_MAX_LEN = 64;

/**
 * Code-point ranges a label may not carry: C0/C1 controls, zero-width marks and
 * the bidi overrides. It is text one user typed (or a picker captured) and
 * every other view renders it back, so it must not smuggle line breaks,
 * invisible padding, or an RTL override that rewrites the row around it.
 */
const LABEL_STRIP_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];

/**
 * Normalize a user-supplied label: drop the characters above, collapse runs of
 * whitespace, trim, cut to {@link ALERT_LABEL_MAX_LEN}. Null means NO label —
 * a reader shows the address rather than an empty string posing as a name.
 *
 * MIRRORED by scrubAlertLabel in backend/src/alerts/params.ts (the backend
 * re-scrubs what it stores); the parity fixtures in both test files pin the
 * identical result for every input.
 */
export function scrubAlertLabel(value: string): string | null {
  // Spread iterates CODE POINTS, so astral characters survive whole rather than
  // losing half a surrogate pair to the filter.
  const kept = [...value].filter((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return !LABEL_STRIP_RANGES.some(([lo, hi]) => code >= lo && code <= hi);
  });
  const cleaned = kept.join("").replace(/\s+/g, " ").trim();
  const capped = [...cleaned].slice(0, ALERT_LABEL_MAX_LEN).join("").trim();
  return capped.length > 0 ? capped : null;
}

/**
 * A rule's optional display name. Accepts a string or an explicit null and
 * always yields the stored form (scrubbed, or null when nothing survives) —
 * never a rejection, because a name is decoration: a label a user cannot spell
 * must not cost them the alert.
 */
export const alertLabelSchema = z
  .string()
  .nullable()
  .transform((value) => (value === null ? null : scrubAlertLabel(value)));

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

/** WALLET_TRADE (follow-a-trader) carries no parameters — the wallet IS the rule. */
export const walletTradeParamsSchema = z.object({}).strict();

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

/**
 * SNAPSHOT conditions — level tests against the token_listings rollup, not the
 * swap stream. Both are one-directional (no `direction`): the backend fires on
 * the transition INTO the satisfied state and re-arms when the metric falls
 * back out, so "24h move ≥ 25%" is a single number and nothing else.
 */
export const tokenPctMoveParamsSchema = z
  .object({
    /** Percentage POINTS matched against |24h change| — a −40% dump is a 40% move. */
    percent: z.number().finite().positive(),
  })
  .strict();

export const tokenVolumeParamsSchema = z
  .object({
    /** 24h volume floor in USD. */
    minUsd: z.number().finite().positive(),
  })
  .strict();

/**
 * Ceiling for a LAUNCH_NAME_MATCH pattern, applied to the RAW string (the
 * .max() below runs before the trim transform — the backend mirror checks the
 * raw length for exactly that parity).
 */
export const ALERT_LAUNCH_PATTERN_MAX_LEN = 64;

/**
 * LAUNCH_NAME_MATCH — "new launch whose token name/symbol contains <text>".
 * SAFETY (non-negotiable, mirrored in backend/src/alerts/params.ts): the
 * pattern is a case-insensitive SUBSTRING ONLY — no regex, no glob — capped at
 * {@link ALERT_LAUNCH_PATTERN_MAX_LEN} and never empty/whitespace-only (an
 * empty pattern would match every launch on chain). Stored trimmed.
 */
export const launchNameMatchParamsSchema = z
  .object({
    pattern: z
      .string()
      .max(ALERT_LAUNCH_PATTERN_MAX_LEN)
      .refine((value) => value.trim().length > 0, "must not be empty")
      .transform((value) => value.trim()),
    /**
     * Which metadata field the substring may hit. `.default()` fires on
     * undefined ONLY — `matchOn: null` is a refusal, and the backend mirror
     * checks `=== undefined` for the same reason (parity fixtures both sides).
     */
    matchOn: z.enum(["name", "symbol", "both"]).default("both"),
  })
  .strict();

/** LAUNCH_BY_DEPLOYER takes no parameters — the deployer wallet is the TARGET. */
export const launchByDeployerParamsSchema = z.object({}).strict();

/** The four judged tier words — the ONLY values a tier rule may claim. */
export const ALERT_DEPLOYER_TIERS = ["first-launch", "established", "mixed", "high-risk"] as const;

/**
 * LAUNCH_BY_DEPLOYER_TIER — one GLOBAL rule covering every launch, matched by
 * the deployer's judged tier at fire time. SAFETY (mirrored verbatim in the
 * backend validator): tiers is a NON-EMPTY subset of the four published tier
 * words, deduped, stored sorted for stable display.
 */
export const launchByTierParamsSchema = z
  .object({
    tiers: z
      .array(z.enum(ALERT_DEPLOYER_TIERS))
      .min(1, "pick at least one tier")
      .transform((arr) => [...new Set(arr)].sort()),
  })
  .strict();

/** Ceiling for an NFT token id: uint256's decimal form is at most 78 digits. */
export const ALERT_NFT_TOKEN_ID_MAX_LEN = 78;

/**
 * NFT_FLOOR_LEVEL — "collection 24h floor above/below X ETH". A LEVEL with
 * re-arm (SnapshotWatcher semantics), generalized with a direction: `above`
 * satisfies at floor >= threshold, `below` at floor <= threshold. Direction is
 * REQUIRED — a floor alert without one is ambiguous, and defaulting would
 * guess which move the owner cares about.
 */
export const nftFloorLevelParamsSchema = z
  .object({
    /** Floor threshold in native ETH. */
    thresholdNative: z.number().finite().positive(),
    direction: z.enum(["above", "below"]),
  })
  .strict();

/** NFT_SALE_OVER — "a sale >= X ETH lands in this collection" (event). */
export const nftSaleOverParamsSchema = z
  .object({
    /** Sale price floor in native ETH. */
    minNative: z.number().finite().positive(),
  })
  .strict();

/**
 * NFT_TOKEN_SALE — "this exact token sells" (event; any price). SAFETY
 * (mirrored backend-side): the id is DECIMAL DIGITS ONLY, non-empty, capped at
 * {@link ALERT_NFT_TOKEN_ID_MAX_LEN} (uint256), leading zeros stripped so the
 * stored form matches nft_sales.token_id exactly ("007" must match "7").
 */
export const nftTokenSaleParamsSchema = z
  .object({
    tokenId: z
      .string()
      .max(ALERT_NFT_TOKEN_ID_MAX_LEN)
      .regex(/^[0-9]+$/, "must be a decimal token id")
      .transform((value) => value.replace(/^0+(?=.)/, "")),
  })
  .strict();

export type NftFloorLevelParams = z.infer<typeof nftFloorLevelParamsSchema>;
export type NftSaleOverParams = z.infer<typeof nftSaleOverParamsSchema>;
export type NftTokenSaleParams = z.infer<typeof nftTokenSaleParamsSchema>;

export type TokenWhaleTradeParams = z.infer<typeof tokenWhaleTradeParamsSchema>;
export type TokenPriceCrossParams = z.infer<typeof tokenPriceCrossParamsSchema>;
export type TokenPctMoveParams = z.infer<typeof tokenPctMoveParamsSchema>;
export type TokenVolumeParams = z.infer<typeof tokenVolumeParamsSchema>;
export type LaunchNameMatchParams = z.infer<typeof launchNameMatchParamsSchema>;
export type LaunchByDeployerParams = z.infer<typeof launchByDeployerParamsSchema>;
export type LaunchByTierParams = z.infer<typeof launchByTierParamsSchema>;

const PARAMS_SCHEMA_BY_CONDITION: Record<AlertConditionKey, z.ZodTypeAny> = {
  WALLET_ANY_TX: walletAnyTxParamsSchema,
  WALLET_TRADE: walletTradeParamsSchema,
  TOKEN_WHALE_TRADE: tokenWhaleTradeParamsSchema,
  TOKEN_PRICE_CROSS: tokenPriceCrossParamsSchema,
  TOKEN_PCT_MOVE: tokenPctMoveParamsSchema,
  TOKEN_VOLUME: tokenVolumeParamsSchema,
  LAUNCH_NAME_MATCH: launchNameMatchParamsSchema,
  LAUNCH_BY_DEPLOYER: launchByDeployerParamsSchema,
  LAUNCH_BY_DEPLOYER_TIER: launchByTierParamsSchema,
  NFT_FLOOR_LEVEL: nftFloorLevelParamsSchema,
  NFT_SALE_OVER: nftSaleOverParamsSchema,
  NFT_TOKEN_SALE: nftTokenSaleParamsSchema,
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
  | { ok: true; targetType: AlertConditionTargetType; target: string }
  | { ok: false; error: string };

/**
 * Validate a rule's watched address for its condition. WALLET and TOKEN
 * conditions both require a checksum-valid address; the stored form is
 * lowercase (matching the repositories and the evaluator's probes). GLOBAL
 * conditions take NO target — absent/null/empty all normalize to the stored
 * '' and anything else is a refusal, never silently dropped.
 */
export function validateAlertTarget(condition: string, target: unknown): AlertTargetResult {
  const targetType = ALERT_CONDITION_TARGET_TYPE[condition as AlertConditionKey];
  if (!targetType) return { ok: false, error: `unknown condition: ${condition}` };
  if (targetType === "GLOBAL") {
    if (
      target === undefined ||
      target === null ||
      (typeof target === "string" && target.trim() === "")
    ) {
      return { ok: true, targetType, target: "" };
    }
    return { ok: false, error: "target must be empty for a global condition" };
  }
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
    // Empty is legal structure now: GLOBAL conditions (launch name rules)
    // carry target '' — validateAlertTarget owns which conditions may.
    target: z.string().max(64),
    params: z.record(z.unknown()).default({}),
    /**
     * What the picker showed when the rule was made ("CASHCAT / WETH"). Sent
     * once at creation and stored on the rule, so the name survives a second
     * device and a rotated client cache — without it a row falls back to a hex
     * address the moment the pool leaves the browser's top-100 list.
     */
    label: alertLabelSchema.optional(),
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

// ------------------------------ delivery contacts ------------------------------
//
// MIRRORED by the contact validators in backend/src/alerts/params.ts. Both
// sides run the one fixture table in ./contact-parity-fixtures.json
// (contactParity.test.ts in each package), so a drift in either copy fails a
// gate rather than a request.

/** The channels a wallet links for itself (Telegram deep link, pasted Discord webhook). */
export const ALERT_EXTERNAL_CHANNELS = ["TELEGRAM", "DISCORD"] as const;

export type AlertExternalChannelKey = (typeof ALERT_EXTERNAL_CHANNELS)[number];

/** Exact and case-sensitive — "telegram" is a refusal, never folded. */
export const alertExternalChannelSchema = z.enum(ALERT_EXTERNAL_CHANNELS);

/** Raw ceiling for a typed verification code, applied before normalisation. */
export const ALERT_VERIFY_CODE_RAW_MAX_LEN = 16;

/**
 * The 6-digit Discord channel-ownership code as a person types it back:
 * whitespace and hyphens are dropped ("482-913", "482 913"), then exactly six
 * ASCII digits must remain. Yields the bare digits.
 */
export const alertVerifyCodeSchema = z
  .string()
  .max(ALERT_VERIFY_CODE_RAW_MAX_LEN)
  .transform((value, ctx) => {
    const digits = value.replace(/[\s-]/g, "");
    if (!/^[0-9]{6}$/.test(digits)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be the 6-digit code" });
      return z.NEVER;
    }
    return digits;
  });

/** Raw ceiling for a pasted webhook URL, applied before the trim. */
export const ALERT_DISCORD_WEBHOOK_URL_MAX_LEN = 256;

/**
 * MIRROR of DISCORD_WEBHOOK_URL_RE in backend/src/notify/discordWebhookApi.ts:
 * the canonical host plus the discordapp.com / ptb. / canary. / `/api/vN`
 * variants; id = 17–20 digit snowflake, token = 60–80 url-safe characters; no
 * query string, no fragment. Linear (no nested quantifiers).
 */
export const DISCORD_WEBHOOK_URL_RE =
  /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{60,80})\/?$/;

/**
 * A pasted Discord webhook URL, trimmed, held to the four Discord hosts, and
 * canonicalised to `https://discord.com/api/webhooks/{id}/{token}` — the form
 * the backend probes and seals. The issue message never echoes the input: the
 * URL is a bearer secret.
 */
export const alertDiscordWebhookUrlSchema = z
  .string()
  .max(ALERT_DISCORD_WEBHOOK_URL_MAX_LEN)
  .transform((value, ctx) => {
    const match = DISCORD_WEBHOOK_URL_RE.exec(value.trim());
    if (!match) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be a Discord webhook URL" });
      return z.NEVER;
    }
    return `https://discord.com/api/webhooks/${match[1]}/${match[2]}`;
  });
