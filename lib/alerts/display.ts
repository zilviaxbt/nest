/**
 * alerts/display — the Alerts Center's vocabulary over SERVER rules.
 *
 * The browser no longer evaluates anything (the backend evaluator does, so
 * alerts fire with the tab closed). What survived the client engine's retirement
 * is exactly this: the words and units the v1 Center speaks, re-pointed at the
 * wire DTOs instead of at a localStorage record.
 *
 * Two translations live here and nowhere else:
 *   kind ⇄ condition — the segmented control's three ids map 1:1 onto the
 *     backend condition keys ("price-cross" → TOKEN_PRICE_CROSS, "pct-move" →
 *     TOKEN_PCT_MOVE, "volume-spike" → TOKEN_VOLUME). A rule carrying any other
 *     condition (armed from some other surface) keeps a null kind and prints its
 *     raw key rather than a sentence we made up.
 *   payload → value — a fired notification's observed number, read from the
 *     payload the evaluator wrote. `pct_move_24h` prefers the SIGNED changePct
 *     over the absolute `value` it matched on, because a −40% dump should read
 *     as −40%.
 *
 * Pool identity: a pools-cache `pool_name` IS the token address, which is what a
 * rule's `target` is. Both sides are lowercased before they meet — the server
 * stores targets lowercased and the cache is not guaranteed to.
 *
 * Naming: the SERVER's `label` (captured from the picker at creation, copied
 * into every fire's payload) is the first name a row has, because it is the only
 * one that survives another device and a rotated pools cache. The client cache
 * is the second, a shortened address the third — a row never invents a name.
 */

import type { AlertConditionKey } from "@/lib/alerts-shared/schemas";
import type { AlertNotificationDto, AlertRuleDto } from "@/lib/alerts-shared/types";
import { shortenAddress } from "@/lib/explorer/format";
import { EM_DASH, formatUsdCompact, formatUsdPrice, toFiniteNumber } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import type { Pool } from "@/lib/types";

export const ALERT_KINDS = [
  "price-cross",
  "pct-move",
  "volume-spike",
  "launch-name",
  "launch-deployer",
  "launch-tier",
  "wallet-trade",
  "nft-floor",
  "nft-sale",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export type PriceCrossDirection = "above" | "below";
/** Which token metadata field a launch-name pattern may hit. */
export type LaunchMatchOn = "name" | "symbol" | "both";

/** Short human label per kind (the condition segmented control). */
export const ALERT_KIND_LABELS: Record<AlertKind, string> = {
  "price-cross": "Price cross",
  "pct-move": "24h move",
  "volume-spike": "Volume",
  "launch-name": "Launch name",
  "launch-deployer": "Launch deployer",
  "launch-tier": "Deployer tier",
  "wallet-trade": "Follow wallet",
  "nft-floor": "NFT floor",
  "nft-sale": "NFT sale",
};

/**
 * The backend condition each kind creates. `nft-sale` is the PRIMARY mapping
 * only: the create form sends NFT_TOKEN_SALE instead when a token id is given
 * (one chip, two conditions — both render back as "NFT sale").
 */
export const CONDITION_BY_KIND: Record<AlertKind, AlertConditionKey> = {
  "price-cross": "TOKEN_PRICE_CROSS",
  "pct-move": "TOKEN_PCT_MOVE",
  "volume-spike": "TOKEN_VOLUME",
  "launch-name": "LAUNCH_NAME_MATCH",
  "launch-deployer": "LAUNCH_BY_DEPLOYER",
  "launch-tier": "LAUNCH_BY_DEPLOYER_TIER",
  "wallet-trade": "WALLET_TRADE",
  "nft-floor": "NFT_FLOOR_LEVEL",
  "nft-sale": "NFT_SALE_OVER",
};

const KIND_BY_CONDITION = new Map<string, AlertKind>(
  (Object.keys(CONDITION_BY_KIND) as AlertKind[]).map((kind) => [CONDITION_BY_KIND[kind], kind]),
);
// The token-id variant of the NFT sale chip (see CONDITION_BY_KIND's doc).
KIND_BY_CONDITION.set("NFT_TOKEN_SALE", "nft-sale");

/** The kind a condition key speaks, or null for one this page has no words for. */
export function alertKindOf(condition: string): AlertKind | null {
  return KIND_BY_CONDITION.get(condition) ?? null;
}

/** The two launch kinds watch events, not a pool — no pair, no threshold. */
export function isLaunchAlertKind(
  kind: AlertKind | null,
): kind is "launch-name" | "launch-deployer" | "launch-tier" {
  return kind === "launch-name" || kind === "launch-deployer" || kind === "launch-tier";
}

/**
 * Event kinds (launches + wallet-trade) watch happenings, not a pool level —
 * no threshold, no live "now …" reading, no pools-cache price chip.
 */
export function isEventAlertKind(
  kind: AlertKind | null,
): kind is "launch-name" | "launch-deployer" | "launch-tier" | "wallet-trade" | "nft-sale" {
  return isLaunchAlertKind(kind) || kind === "wallet-trade" || kind === "nft-sale";
}

/**
 * The two NFT kinds watch a COLLECTION contract, not a pool — no pair picker,
 * no pools-cache price chip, no live "now …" reading (the floor is served by
 * the NFT stats, which this browser's pools cache knows nothing about).
 */
export function isNftAlertKind(kind: AlertKind | null): kind is "nft-floor" | "nft-sale" {
  return kind === "nft-floor" || kind === "nft-sale";
}

/** Fire once and retire, or stay armed and keep firing. */
export type AlertRepeatMode = "once" | "repeat";

/**
 * The repeat mode a NEW rule of this kind should open on.
 *
 * A price threshold is crossed once and is done, so one-shot (v1's law) is
 * right there. But following a wallet or a deployer is a subscription to a
 * stream: one-shot would retire the rule after the trader's very next trade
 * while the Follow button, the rule summary and the form copy all promise
 * "every trade". Defaults belong with the kind vocabulary, not the form.
 */
export function defaultRepeatFor(kind: AlertKind): AlertRepeatMode {
  return isEventAlertKind(kind) ? "repeat" : "once";
}

/** The launch-kind inputs a create form supplies (see alertParamsFor). */
export interface LaunchAlertInput {
  pattern: string;
  matchOn: LaunchMatchOn;
  /** launch-tier only: the judged tiers the rule subscribes to. */
  tiers?: string[];
}

/**
 * The strict params body for one kind. TOKEN_PCT_MOVE and TOKEN_VOLUME take
 * their number and NOTHING else — both schemas are .strict(), so shipping the
 * form's Above/Below with them is a 400, not a hint. The launch kinds ignore
 * threshold/direction entirely: launch-name carries the form's pattern inputs,
 * launch-deployer carries nothing (its wallet is the rule TARGET).
 */
export function alertParamsFor(
  kind: AlertKind,
  threshold: number,
  direction: PriceCrossDirection,
  launch?: LaunchAlertInput,
): Record<string, unknown> {
  switch (kind) {
    case "price-cross":
      return { threshold, direction };
    case "pct-move":
      return { percent: threshold };
    case "volume-spike":
      return { minUsd: threshold };
    case "launch-name":
      return { pattern: launch?.pattern ?? "", matchOn: launch?.matchOn ?? "both" };
    case "launch-deployer":
      return {};
    case "launch-tier":
      // Default = the warn-me pair: collapse-driven tiers only. The picker
      // overrides via LaunchAlertInput.tiers.
      return { tiers: launch?.tiers?.length ? launch.tiers : ["high-risk", "mixed"] };
    case "wallet-trade":
      return {};
    // NFT kinds: threshold is in NATIVE ETH, not USD. nft-sale here is the
    // any-token variant (NFT_SALE_OVER); the form sends NFT_TOKEN_SALE params
    // itself when a token id is given.
    case "nft-floor":
      return { thresholdNative: threshold, direction };
    case "nft-sale":
      return { minNative: threshold };
  }
}

/* ── Pool metrics (the shared cache, read for display only) ──────────── */

/** Metrics the alert kinds are compared against, from one cached pool row. */
export interface PoolMetrics {
  /** USD price of the display-base token (the payload's price_usd). */
  price: number | null;
  /** 24h price change in percent points (signed). */
  pct24h: number | null;
  /** 24h volume in USD. */
  vol24h: number | null;
}

/** Extract alert metrics from a cached pool row (string-or-number tolerant). */
export function poolMetrics(pool: Pool): PoolMetrics {
  const ext = pool as Pool & {
    price_usd?: number | string | null;
    price_change_24h?: number | string | null;
  };
  return {
    price: toFiniteNumber(ext.price_usd),
    pct24h: toFiniteNumber(ext.price_change_24h),
    vol24h: toFiniteNumber(pool.volume_24h_usd),
  };
}

/* ── Rules → rows ────────────────────────────────────────────────────── */

export interface AlertRuleView {
  id: number;
  condition: string;
  /** null when the condition is not one of this page's three. */
  kind: AlertKind | null;
  /** Lowercased token address — the pools cache's pool_name. */
  target: string;
  /**
   * The display name the server stored with the rule ("CASHCAT / WETH"), or
   * null when it carries none. Read BEFORE the pools cache: it is what makes a
   * rule read as itself on a second device and after the cache rotates.
   */
  label: string | null;
  threshold: number | null;
  direction: PriceCrossDirection | null;
  /**
   * The launch kinds' whole condition sentence, built from the rule's params
   * ("New launch name contains \"moon\""). Null for the numeric kinds — their
   * sentence is composed from threshold/direction in describeAlertCondition.
   */
  summary: string | null;
  enabled: boolean;
  oneShot: boolean;
  /** Paused by the user: disabled while it still has firing left to do. */
  muted: boolean;
  /**
   * A one-shot rule the server has already fired and switched off. It lives in
   * the Fired card as its notification, so the Active card drops it. Repeating
   * rules are never spent — disabling one is always a mute.
   */
  spent: boolean;
  /** Epoch ms (the wire carries unix seconds). */
  createdAt: number;
  lastFiredAt: number | null;
  fireCount: number;
}

function directionOf(params: Record<string, unknown>): PriceCrossDirection | null {
  const raw = params.direction;
  return raw === "above" || raw === "below" ? raw : null;
}

/** Non-empty string off a loose record, else null — payloads/params are wire data. */
function str(source: Record<string, unknown>, key: string): string | null {
  const raw = source[key];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** Tier keys → the words sentences use (behaviour-record language). */
const TIER_WORDS: Record<string, string> = {
  "first-launch": "first-launch",
  established: "established",
  mixed: "mixed-record",
  "high-risk": "high-risk",
};

/**
 * A launch RULE's condition sentence, from its stored params. Null when the
 * params are unreadable — the row then prints its raw condition key rather
 * than an invented sentence.
 */
function launchRuleSummary(kind: AlertKind, params: Record<string, unknown>): string | null {
  if (kind === "launch-deployer") return "Any new launch by this deployer";
  if (kind === "wallet-trade") return "Every DEX trade by this wallet";
  if (kind === "launch-tier") {
    const tiers = Array.isArray(params.tiers)
      ? (params.tiers as unknown[]).filter((t): t is string => typeof t === "string" && TIER_WORDS[t] !== undefined)
      : [];
    if (tiers.length === 0) return null;
    return `Any launch by a ${tiers.map((t) => TIER_WORDS[t]).join(" or ")} deployer`;
  }
  if (kind !== "launch-name") return null;
  const pattern = str(params, "pattern");
  if (!pattern) return null;
  const matchOn = params.matchOn;
  const field =
    matchOn === "name" ? "name" : matchOn === "symbol" ? "symbol" : "name or symbol";
  return `New launch ${field} contains "${pattern}"`;
}

/** ETH amount for the NFT sentences — trims trailing zeros, never invents precision. */
function ethText(value: number): string {
  return `${Number(value.toFixed(4))} ETH`;
}

/**
 * An NFT RULE's condition sentence, from its stored condition + params. Null
 * when the params are unreadable — the row then prints its raw condition key.
 */
function nftRuleSummary(condition: string, params: Record<string, unknown>): string | null {
  if (condition === "NFT_FLOOR_LEVEL") {
    const t = params.thresholdNative;
    const d = params.direction;
    if (typeof t !== "number" || !Number.isFinite(t) || (d !== "above" && d !== "below")) {
      return null;
    }
    return `Floor ${d === "below" ? "≤" : "≥"} ${ethText(t)}`;
  }
  if (condition === "NFT_SALE_OVER") {
    const m = params.minNative;
    if (typeof m !== "number" || !Number.isFinite(m)) return null;
    return `Any sale ≥ ${ethText(m)}`;
  }
  if (condition === "NFT_TOKEN_SALE") {
    const id = str(params, "tokenId");
    return id ? `Token #${id} sells` : null;
  }
  return null;
}

/**
 * An NFT FIRE's sentence, from the payload the evaluator wrote:
 * floor — `Floor hit 0.42 ETH (≤ 0.5 ETH)`;
 * sale — `#123 sold for 2.4 ETH`. Unpriced sales state that rather than a 0.
 */
function nftFiredSummary(condition: string, payload: Record<string, unknown>): string | null {
  if (condition === "NFT_FLOOR_LEVEL") {
    const value = num(payload, "value");
    const threshold = num(payload, "threshold");
    const d = payload.direction;
    if (value === null || threshold === null || (d !== "above" && d !== "below")) return null;
    return `Floor hit ${ethText(value)} (${d === "below" ? "≤" : "≥"} ${ethText(threshold)})`;
  }
  if (condition === "NFT_SALE_OVER" || condition === "NFT_TOKEN_SALE") {
    const id = str(payload, "tokenId");
    const price = num(payload, "priceNative");
    if (!id) return null;
    return price !== null ? `#${id} sold for ${ethText(price)}` : `#${id} sold (price unresolved)`;
  }
  return null;
}

/**
 * The deployer's judged record as a sentence clause, from the stamp the
 * evaluator wrote AT FIRE TIME (deployerTier/deployerJudged/…): the counts an
 * inbox row shows are what was known when it fired, not what is known now.
 * Same honesty gates as the launch-card chip: a clean record is claimed only
 * at full coverage, partial scoring may state a collapse floor (undercounts
 * only), all-young reads unjudged, and an absent stamp renders NOTHING.
 */
export function deployerRecordClause(payload: Record<string, unknown>): string {
  const n = (key: string): number | null => {
    const v = payload[key];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  };
  const judged = n("deployerJudged");
  const collapsed = n("deployerCollapsed");
  const totalPrior = n("deployerTotalPrior");
  const rawPrior = n("deployerRawPrior");
  if (judged === null || collapsed === null) return "";
  const covered = totalPrior !== null && judged >= totalPrior;
  if (covered && totalPrior === 0 && judged === 0) {
    if (!rawPrior) return " — deployer's first launch";
    return ` — deployer has ${rawPrior} token${rawPrior === 1 ? "" : "s"} under 7 days old, unjudged`;
  }
  if (!covered) {
    if (collapsed > 0) return ` — deployer record: ≥${collapsed} collapsed (scoring incomplete)`;
    return "";
  }
  return ` — deployer record: ${collapsed}/${judged} prior collapsed`;
}

/**
 * A launch FIRE's sentence, from the payload the evaluator wrote:
 * name-kind — `Launch: SYMBOL matched "moon" on Pons`;
 * deployer-kind — `New launch by 0x1234…cdef on Pons`.
 * Every part degrades honestly: an unresolved symbol falls back to the token
 * address, an unknown pad drops its clause — nothing is invented.
 */
function launchFiredSummary(
  kind: AlertKind,
  condition: string,
  payload: Record<string, unknown>,
): string | null {
  const padName = str(payload, "padName");
  const onPad = padName ? ` on ${padName}` : "";
  // Name and address BOTH, never just the name: a row reading `Launch: TRUTH
  // matched "TRUTH" on Pons` tells the reader nothing they can act on — half
  // the coins on this chain share a name, and the address is the only thing
  // that identifies which one just launched.
  const token = str(payload, "token");
  const addr = token ? ` ${shortenAddress(token, 6)}` : "";
  if (kind === "launch-name") {
    const shown = str(payload, "tokenSymbol") ?? (token ? shortenAddress(token, 6) : EM_DASH);
    const pattern = str(payload, "pattern");
    if (!pattern) return null;
    const named = str(payload, "tokenSymbol") ? `${shown}${addr}` : shown;
    return `Launch: ${named} matched "${pattern}"${onPad}${deployerRecordClause(payload)}`;
  }
  if (kind === "launch-deployer" || condition === "LAUNCH_BY_DEPLOYER") {
    const deployer = str(payload, "deployer");
    const shown = str(payload, "tokenSymbol") ?? str(payload, "tokenName");
    const what = shown ? `${shown}${addr}` : token ? shortenAddress(token, 6) : "a token";
    const base = deployer
      ? `New launch by ${shortenAddress(deployer, 6)}: ${what}${onPad}`
      : `New launch: ${what}${onPad}`;
    return `${base}${deployerRecordClause(payload)}`;
  }
  if (kind === "launch-tier" || condition === "LAUNCH_BY_DEPLOYER_TIER") {
    // Lede = the matched tier AT FIRE TIME (stored in the payload); the
    // record clause carries the counts behind the word.
    const matched = str(payload, "matchedTier");
    const lede = matched && TIER_WORDS[matched] ? `${capitalize(TIER_WORDS[matched])} deployer launched` : "Launch by watched tier:";
    const shown = str(payload, "tokenSymbol") ?? str(payload, "tokenName");
    const what = shown ? `${shown}${addr}` : token ? shortenAddress(token, 6) : "a token";
    return `${lede} ${what}${onPad}${deployerRecordClause(payload)}`;
  }
  return null;
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s;
}

/**
 * A wallet-trade FIRE's sentence: "Bought $123 of PEPE" — side + size + token,
 * each part degrading honestly (unknown side reads "Traded", unresolved symbol
 * falls back to the token address, no size clause when USD was unpriceable).
 */
function walletTradeFiredSummary(payload: Record<string, unknown>): string {
  const side =
    payload.side === "buy" ? "Bought" : payload.side === "sell" ? "Sold" : "Traded";
  const token = str(payload, "token");
  const symbol = str(payload, "tokenSymbol") ?? (token ? shortenAddress(token, 6) : null);
  const usdRaw = payload.amountUsd;
  const usd = typeof usdRaw === "number" && Number.isFinite(usdRaw) ? usdRaw : null;
  return `${side}${usd != null ? ` ${formatUsdCompact(usd)}` : ""}${symbol ? ` of ${symbol}` : ""}`;
}

/**
 * A fired row's call-to-action, when its payload carries the ingredients: a
 * wallet-trade fire links to the pair page with the swap ticket pre-focused
 * on the same side — the follow-the-trader loop's one-tap landing.
 */
export function firedAlertCta(
  kind: AlertKind | null,
  payload: Record<string, unknown>,
): Array<{ href: string; label: string }> {
  const out: Array<{ href: string; label: string }> = [];

  if (kind === "wallet-trade") {
    const pair = str(payload, "pair");
    if (pair) {
      // Only pre-focus a side we actually know. Defaulting an unknown side to
      // buy would open the BUY ticket under a row whose own text says "Sold" —
      // the one place a wrong default costs the reader money.
      const side = payload.side === "sell" ? "sell" : payload.side === "buy" ? "buy" : null;
      out.push({
        href: `/pair/${pair.toLowerCase()}${side ? `?swap=${side}` : ""}`,
        label: "Trade",
      });
    }
    const wallet = str(payload, "wallet");
    if (wallet) out.push({ href: `/explorer/address/${wallet.toLowerCase()}`, label: "Wallet" });
    return out;
  }

  // NFT rows lead to their collection page — the fan, the gallery and the
  // tape are all there, receipts included.
  const collection = str(payload, "collection");
  if (collection && kind !== null && isNftAlertKind(kind)) {
    out.push({ href: `/nft/${collection.toLowerCase()}`, label: "Collection" });
    return out;
  }

  // Everything else: a fired row that names a coin but hands over no address
  // is a dead end — the reader has to go find it themselves, which is the
  // whole job the alert was supposed to do. Launch and token payloads already
  // carry the pool, the token and (for launches) the deployer.
  const pool = str(payload, "pool") ?? str(payload, "pair");
  const token = str(payload, "token");
  if (pool) out.push({ href: `/pair/${pool.toLowerCase()}`, label: "Chart" });
  else if (token) out.push({ href: `/token/${token.toLowerCase()}`, label: "Token" });

  // A launch row is about the deployer as much as the coin: link the judged
  // RECORD page (every launch + outcome + Follow), not the raw explorer view.
  const deployer = str(payload, "deployer");
  if (deployer && isLaunchAlertKind(kind)) {
    out.push({ href: `/deployer/${deployer.toLowerCase()}`, label: "Deployer" });
  }
  return out;
}

function thresholdOf(kind: AlertKind | null, params: Record<string, unknown>): number | null {
  const raw =
    kind === "price-cross"
      ? params.threshold
      : kind === "pct-move"
        ? params.percent
        : kind === "volume-spike"
          ? params.minUsd
          : null;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/** One server rule as the Alerts Center reads it. */
export function toRuleView(rule: AlertRuleDto): AlertRuleView {
  const kind = alertKindOf(rule.condition);
  const params = rule.params ?? {};
  const lastFiredAt = rule.lastFiredAt != null ? rule.lastFiredAt * 1000 : null;
  return {
    id: rule.id,
    condition: rule.condition,
    kind,
    target: rule.target.toLowerCase(),
    label: rule.label ?? null,
    threshold: thresholdOf(kind, params),
    direction: kind === "price-cross" ? directionOf(params) : null,
    summary:
      kind !== null && isNftAlertKind(kind)
        ? nftRuleSummary(rule.condition, params)
        : kind !== null && isEventAlertKind(kind)
          ? launchRuleSummary(kind, params)
          : null,
    enabled: rule.enabled,
    oneShot: rule.oneShot,
    muted: !rule.enabled && !(rule.oneShot && lastFiredAt != null),
    spent: !rule.enabled && rule.oneShot && lastFiredAt != null,
    createdAt: rule.createdAt * 1000,
    lastFiredAt,
    fireCount: rule.fireCount,
  };
}

/* ── Notifications → rows ────────────────────────────────────────────── */

export interface FiredAlertView {
  id: number;
  ruleId: number;
  condition: string;
  kind: AlertKind | null;
  /** Per-kind call-to-action link (wallet-trade → pair page, ticket focused). */
  /** Where this row leads — a fired alert with nowhere to click is a dead end. */
  cta: Array<{ href: string; label: string }>;
  /** Lowercased token address from the payload; null when it carried none. */
  target: string | null;
  /**
   * The rule's display name, COPIED into the fire's payload. The inbox is served
   * without a rule join and a spent one-shot rule can be deleted out from under
   * its own history, so this is the only name a fired row will ever have of its
   * own — null when the rule carried none.
   */
  label: string | null;
  /** Epoch ms. */
  firedAt: number;
  /** The observed number, in the kind's own unit (signed for pct moves). */
  value: number | null;
  threshold: number | null;
  direction: PriceCrossDirection | null;
  /**
   * The launch kinds' whole fired sentence, built from the payload ("Launch:
   * PEPE matched \"pep\" on Pons"). Null for the numeric kinds.
   */
  summary: string | null;
  read: boolean;
}

function num(payload: Record<string, unknown>, key: string): number | null {
  const raw = payload[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/** One inbox notification as a Fired row. Absent fields stay absent. */
export function toFiredView(notification: AlertNotificationDto): FiredAlertView {
  const payload = notification.payload ?? {};
  const kind = alertKindOf(notification.condition);
  const token = payload.token;
  const label = payload.label;
  const crossedTo = payload.crossedTo;
  // pct_move_24h matched on |Δ| but the payload also carries the SIGNED change:
  // show the sign, fall back to what actually matched.
  const value =
    kind === "price-cross"
      ? num(payload, "priceUsd")
      : kind === "pct-move"
        ? (num(payload, "changePct") ?? num(payload, "value"))
        : num(payload, "value");
  return {
    id: notification.id,
    ruleId: notification.ruleId,
    condition: notification.condition,
    kind,
    cta: firedAlertCta(kind, payload),
    // A follow-a-wallet row is ABOUT the wallet: identify it by the wallet, so
    // an unlabelled rule does not present itself as the token it happened to
    // trade. Every other kind is about its token.
    target:
      kind === "wallet-trade"
        ? (str(payload, "wallet")?.toLowerCase() ?? null)
        : kind !== null && isNftAlertKind(kind)
          ? (str(payload, "collection")?.toLowerCase() ?? null)
          : typeof token === "string" && token
            ? token.toLowerCase()
            : null,
    label: typeof label === "string" && label ? label : null,
    firedAt: notification.firedAt * 1000,
    // The wallet-trade summary already reads "Bought $123 of PEPE"; carrying
    // the same figure in `value` printed it twice, the second time under "at",
    // which means PRICE on every other kind. NFT sentences likewise carry
    // their whole figure (in ETH — the value column would print it as USD).
    value: kind === "wallet-trade" || (kind !== null && isNftAlertKind(kind)) ? null : value,
    threshold: kind !== null && isNftAlertKind(kind) ? null : num(payload, "threshold"),
    direction: crossedTo === "above" || crossedTo === "below" ? crossedTo : null,
    summary:
      kind === "wallet-trade"
        ? walletTradeFiredSummary(payload)
        : kind !== null && isNftAlertKind(kind)
          ? nftFiredSummary(notification.condition, payload)
          : kind !== null && isLaunchAlertKind(kind)
            ? launchFiredSummary(kind, notification.condition, payload)
            : null,
    read: notification.read,
  };
}

/* ── Names ───────────────────────────────────────────────────────────── */

/**
 * What a row calls its target when this browser's pools cache cannot help (the
 * bell's toast, a pair that rotated out of the top list, another device): the
 * SERVER's stored label, else a shortened address, else the em dash. Never an
 * invented name, and never a bare `0x…` when a real name was captured.
 */
export function alertTargetName(label: string | null, target: string | null): string {
  if (label) return label;
  return target ? shortenAddress(target, 6) : EM_DASH;
}

/* ── Sentences ───────────────────────────────────────────────────────── */

/** Percent-point threshold with the delta formatter's decimal bands. */
function pctThresholdText(threshold: number): string {
  return `${threshold.toFixed(threshold < 10 ? 1 : 0)}%`;
}

export interface DescribableAlert {
  condition: string;
  kind: AlertKind | null;
  threshold: number | null;
  direction: PriceCrossDirection | null;
  /** The launch kinds' pre-built sentence (rule params or fired payload). */
  summary?: string | null;
}

/**
 * The alert's condition, e.g. "Price ≥ $0.0042" / "24h move ≥ 25%". The launch
 * kinds carry their whole sentence in `summary` (their condition has no number
 * to compose). A rule this page has no vocabulary for prints its raw condition
 * key — never an invented sentence, and never a defaulted direction.
 */
export function describeAlertCondition(alert: DescribableAlert): string {
  if (alert.summary) return alert.summary;
  if (alert.kind === null || alert.threshold === null) return alert.condition;
  switch (alert.kind) {
    case "price-cross":
      return `Price ${alert.direction === "below" ? "≤" : "≥"} ${formatUsdPrice(alert.threshold)}`;
    case "pct-move":
      return `24h move ≥ ${pctThresholdText(alert.threshold)}`;
    case "volume-spike":
      return `24h volume ≥ ${formatUsdCompact(alert.threshold)}`;
    // No threshold exists for the event kinds, so this is unreachable (the
    // guard above already returned) — the cases satisfy exhaustiveness.
    case "launch-name":
    case "launch-deployer":
    case "launch-tier":
    case "wallet-trade":
    // NFT kinds carry their whole sentence in summary, so these are equally
    // unreachable — the cases satisfy exhaustiveness.
    case "nft-floor":
    case "nft-sale":
      return alert.condition;
  }
}

/** A fired/observed metric value in the alert's own unit. */
export function alertValueText(kind: AlertKind, value: number): string {
  switch (kind) {
    case "price-cross":
      return formatUsdPrice(value);
    case "pct-move":
      return formatDelta(value);
    case "volume-spike":
      return formatUsdCompact(value);
    // The launch kinds carry no numeric value (their views keep value null),
    // so this is never reached at runtime — plain digits, not an invention.
    case "launch-name":
    case "launch-deployer":
    case "launch-tier":
      return String(value);
    // wallet-trade's value is the trade's USD size.
    case "wallet-trade":
      return formatUsdCompact(value);
    // NFT views keep value null (their sentences carry the ETH figure), so
    // these are never reached at runtime — plain digits, not an invention.
    case "nft-floor":
    case "nft-sale":
      return String(value);
  }
}

/** The live "now …" reading for an active rule, or null when unavailable. */
export function currentValueText(
  alert: DescribableAlert,
  metrics: PoolMetrics | null,
): string | null {
  // NFT kinds have no reading in the POOLS cache — their floor lives in the
  // NFT stats, which this browser's pool metrics know nothing about.
  if (
    !metrics ||
    alert.kind === null ||
    isEventAlertKind(alert.kind) ||
    isNftAlertKind(alert.kind)
  ) {
    return null;
  }
  const value =
    alert.kind === "price-cross"
      ? metrics.price
      : alert.kind === "pct-move"
        ? metrics.pct24h
        : metrics.vol24h;
  return value == null ? null : alertValueText(alert.kind, value);
}
