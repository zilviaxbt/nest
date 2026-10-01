/**
 * Plain-text renderer for the external alert channels (Telegram, Discord).
 *
 * The words are the Alerts Center's: everything from `firedView` down to
 * `describeCondition` mirrors lib/alerts/display.ts (toFiredView,
 * describeAlertCondition, alertValueText, alertTargetName, firedAlertCta) and
 * the formatters it imports (lib/format money/number, lib/market-format
 * formatDelta, lib/explorer/format shortenAddress). The backend cannot import
 * that code — it sits outside this package — so the shared table
 * lib/alerts-shared/render-parity-fixtures.json is run through BOTH sides
 * (render.test.ts here, lib/alerts/renderParity.test.ts there). A wording
 * change on either side fails one of the two.
 *
 * Message shape (owner ruling U6 default — plain text, no parse_mode, no
 * markdown, no embeds, no emoji):
 *   line 1  Nest alert — <label or short address>
 *   line 2  <condition sentence> · <value>        (" · <value>" only when there is one)
 *   line 3  <ALERTS_PUBLIC_BASE_URL><pair/token/wallet path>   (omitted without a base URL)
 *   line 4  +N suppressed                          (only after the hourly cap dropped some)
 */

import { clampUtf16 } from "../notify/common";

export const EM_DASH = "—";
const MINUS = "−";
const LOCALE = "en-US";

/** Field caps: a token symbol is chain data and can be 32KB. */
const NAME_MAX = 120;
const SENTENCE_MAX = 400;

// ------------------------------- vocabulary ---------------------------------

export type AlertKind =
  | "price-cross"
  | "pct-move"
  | "volume-spike"
  | "launch-name"
  | "launch-deployer"
  | "launch-tier"
  | "wallet-trade"
  | "nft-floor"
  | "nft-sale";

/** display.ts CONDITION_BY_KIND, inverted, plus the NFT_TOKEN_SALE variant. */
const KIND_BY_CONDITION: ReadonlyMap<string, AlertKind> = new Map<string, AlertKind>([
  ["TOKEN_PRICE_CROSS", "price-cross"],
  ["TOKEN_PCT_MOVE", "pct-move"],
  ["TOKEN_VOLUME", "volume-spike"],
  ["LAUNCH_NAME_MATCH", "launch-name"],
  ["LAUNCH_BY_DEPLOYER", "launch-deployer"],
  ["LAUNCH_BY_DEPLOYER_TIER", "launch-tier"],
  ["WALLET_TRADE", "wallet-trade"],
  ["NFT_FLOOR_LEVEL", "nft-floor"],
  ["NFT_SALE_OVER", "nft-sale"],
  ["NFT_TOKEN_SALE", "nft-sale"],
]);

export function alertKindOf(condition: string): AlertKind | null {
  return KIND_BY_CONDITION.get(condition) ?? null;
}

function isLaunchKind(kind: AlertKind | null): boolean {
  return kind === "launch-name" || kind === "launch-deployer" || kind === "launch-tier";
}

function isNftKind(kind: AlertKind | null): boolean {
  return kind === "nft-floor" || kind === "nft-sale";
}

const TIER_WORDS: Readonly<Record<string, string>> = {
  "first-launch": "first-launch",
  established: "established",
  mixed: "mixed-record",
  "high-risk": "high-risk",
};

// ------------------------------- formatters ---------------------------------

function toFiniteNumber(v: unknown): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function shortenAddress(address: string | null | undefined, size = 4): string {
  if (!address) return "";
  if (address.length <= size * 2 + 2) return address;
  return `${address.slice(0, size + 2)}…${address.slice(-size)}`;
}

const COMPACT_CEILING = 1e15;

export function formatUsdCompact(value: unknown): string {
  const n = toFiniteNumber(value);
  if (n == null || n === 0) return EM_DASH;
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= COMPACT_CEILING) return n < 0 ? "<-$999T" : ">$999T";
  if (abs >= 1e12) return `${sign}$${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 0.0001) return `${sign}$${abs.toFixed(4)}`;
  return `${sign}$${abs.toFixed(6)}`;
}

export function formatUsdPrice(value: unknown): string {
  const n = toFiniteNumber(value);
  if (n == null || n <= 0) return EM_DASH;
  if (n >= 1000) {
    return `$${n.toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(4)}`;
  if (n >= 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(8)}`;
}

/** lib/market-format formatDelta: MULTIPLIER_MIN_PCT 1000, MOVING_MAX_PCT 10. */
export function formatDelta(value: unknown): string {
  const n = toFiniteNumber(value);
  if (n == null) return EM_DASH;
  if (n >= 1000) return `×${(1 + n / 100).toFixed(1)}`;
  const abs = Math.abs(n);
  const sign = n > 0 ? "+" : n < 0 ? MINUS : "";
  return `${sign}${abs.toFixed(abs < 10 ? 1 : 0)}%`;
}

function ethText(value: number): string {
  return `${Number(value.toFixed(4))} ETH`;
}

function pctThresholdText(threshold: number): string {
  return `${threshold.toFixed(threshold < 10 ? 1 : 0)}%`;
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s;
}

function str(source: Record<string, unknown>, key: string): string | null {
  const raw = source[key];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function num(source: Record<string, unknown>, key: string): number | null {
  const raw = source[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

// -------------------------------- sentences ---------------------------------

/** display.ts deployerRecordClause. */
function deployerRecordClause(payload: Record<string, unknown>): string {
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

/** display.ts launchFiredSummary. */
function launchFiredSummary(kind: AlertKind, condition: string, payload: Record<string, unknown>): string | null {
  const padName = str(payload, "padName");
  const onPad = padName ? ` on ${padName}` : "";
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
    const matched = str(payload, "matchedTier");
    const lede =
      matched && TIER_WORDS[matched] ? `${capitalize(TIER_WORDS[matched])} deployer launched` : "Launch by watched tier:";
    const shown = str(payload, "tokenSymbol") ?? str(payload, "tokenName");
    const what = shown ? `${shown}${addr}` : token ? shortenAddress(token, 6) : "a token";
    return `${lede} ${what}${onPad}${deployerRecordClause(payload)}`;
  }
  return null;
}

/** display.ts walletTradeFiredSummary. */
function walletTradeFiredSummary(payload: Record<string, unknown>): string {
  const side = payload.side === "buy" ? "Bought" : payload.side === "sell" ? "Sold" : "Traded";
  const token = str(payload, "token");
  const symbol = str(payload, "tokenSymbol") ?? (token ? shortenAddress(token, 6) : null);
  const usdRaw = payload.amountUsd;
  const usd = typeof usdRaw === "number" && Number.isFinite(usdRaw) ? usdRaw : null;
  return `${side}${usd != null ? ` ${formatUsdCompact(usd)}` : ""}${symbol ? ` of ${symbol}` : ""}`;
}

/** display.ts nftFiredSummary. */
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

const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

/** A lowercased 0x address from the payload, or null — nothing else becomes a link path. */
function pathAddress(payload: Record<string, unknown>, key: string): string | null {
  const raw = str(payload, key)?.toLowerCase();
  return raw && ADDRESS_RE.test(raw) ? raw : null;
}

/**
 * display.ts firedAlertCta — its FIRST entry only (the link a message
 * carries). Path components must be 0x addresses: the payload is evaluator
 * output, and a link a stranger taps should be one this code built.
 */
function primaryPath(kind: AlertKind | null, payload: Record<string, unknown>): string | null {
  if (kind === "wallet-trade") {
    const pair = pathAddress(payload, "pair");
    if (pair) {
      const side = payload.side === "sell" ? "sell" : payload.side === "buy" ? "buy" : null;
      return `/pair/${pair}${side ? `?swap=${side}` : ""}`;
    }
    const wallet = pathAddress(payload, "wallet");
    return wallet ? `/explorer/address/${wallet}` : null;
  }
  const collection = pathAddress(payload, "collection");
  if (collection && kind !== null && isNftKind(kind)) return `/nft/${collection}`;
  const pool = pathAddress(payload, "pool") ?? pathAddress(payload, "pair");
  if (pool) return `/pair/${pool}`;
  const token = pathAddress(payload, "token");
  if (token) return `/token/${token}`;
  const deployer = pathAddress(payload, "deployer");
  if (deployer && isLaunchKind(kind)) return `/deployer/${deployer}`;
  return null;
}

/** display.ts FiredAlertView, reduced to what a message prints. */
interface FiredView {
  readonly condition: string;
  readonly kind: AlertKind | null;
  readonly target: string | null;
  readonly label: string | null;
  readonly value: number | null;
  readonly threshold: number | null;
  readonly direction: "above" | "below" | null;
  readonly summary: string | null;
}

/** display.ts toFiredView. */
function firedView(condition: string, payload: Record<string, unknown>): FiredView {
  const kind = alertKindOf(condition);
  const token = payload.token;
  const label = payload.label;
  const crossedTo = payload.crossedTo;
  const value =
    kind === "price-cross"
      ? num(payload, "priceUsd")
      : kind === "pct-move"
        ? (num(payload, "changePct") ?? num(payload, "value"))
        : num(payload, "value");
  return {
    condition,
    kind,
    target:
      kind === "wallet-trade"
        ? (str(payload, "wallet")?.toLowerCase() ?? null)
        : kind !== null && isNftKind(kind)
          ? (str(payload, "collection")?.toLowerCase() ?? null)
          : typeof token === "string" && token
            ? token.toLowerCase()
            : null,
    label: typeof label === "string" && label ? label : null,
    value: kind === "wallet-trade" || (kind !== null && isNftKind(kind)) ? null : value,
    threshold: kind !== null && isNftKind(kind) ? null : num(payload, "threshold"),
    direction: crossedTo === "above" || crossedTo === "below" ? crossedTo : null,
    summary:
      kind === "wallet-trade"
        ? walletTradeFiredSummary(payload)
        : kind !== null && isNftKind(kind)
          ? nftFiredSummary(condition, payload)
          : kind !== null && isLaunchKind(kind)
            ? launchFiredSummary(kind, condition, payload)
            : null,
  };
}

/** display.ts describeAlertCondition. */
function describeCondition(view: FiredView): string {
  if (view.summary) return view.summary;
  if (view.kind === null || view.threshold === null) return view.condition;
  switch (view.kind) {
    case "price-cross":
      return `Price ${view.direction === "below" ? "≤" : "≥"} ${formatUsdPrice(view.threshold)}`;
    case "pct-move":
      return `24h move ≥ ${pctThresholdText(view.threshold)}`;
    case "volume-spike":
      return `24h volume ≥ ${formatUsdCompact(view.threshold)}`;
    default:
      return view.condition;
  }
}

/** display.ts alertValueText. */
function valueText(kind: AlertKind, value: number): string {
  switch (kind) {
    case "price-cross":
      return formatUsdPrice(value);
    case "pct-move":
      return formatDelta(value);
    case "volume-spike":
    case "wallet-trade":
      return formatUsdCompact(value);
    default:
      return String(value);
  }
}

/** display.ts alertTargetName. */
function targetName(label: string | null, target: string | null): string {
  if (label) return label;
  return target ? shortenAddress(target, 6) : EM_DASH;
}

/** The four parts of a fired alert, each exactly as the Fired row prints it. */
export interface FireParts {
  readonly kind: AlertKind | null;
  /** alertTargetName(label, target). */
  readonly name: string;
  /** describeAlertCondition(view). */
  readonly sentence: string;
  /** alertValueText(kind, value), or null when the row shows no value. */
  readonly value: string | null;
  /** firedAlertCta(kind, payload)[0].href, or null when the row has no link. */
  readonly path: string | null;
}

export function describeFire(condition: string, payload: Record<string, unknown>): FireParts {
  const view = firedView(condition, payload ?? {});
  return {
    kind: view.kind,
    name: targetName(view.label, view.target),
    sentence: describeCondition(view),
    value: view.kind !== null && view.value !== null ? valueText(view.kind, view.value) : null,
    path: primaryPath(view.kind, payload ?? {}),
  };
}

// --------------------------------- messages ---------------------------------

export type RenderFlavor = "telegram" | "discord";

export interface RenderOptions {
  readonly flavor: RenderFlavor;
  /** ALERTS_PUBLIC_BASE_URL without a trailing slash; no link line when absent. */
  readonly baseUrl?: string;
  /** Messages the hourly cap dropped for this destination since its last send. */
  readonly suppressed?: number;
}

/**
 * Text that came from a payload (labels, token symbols — chain data anyone
 * can set) may not shape the message: control and line-separator characters
 * become spaces (no forged lines), bidi controls go (no visual reordering),
 * and a URL scheme separator is broken so a symbol like "https://claim.example"
 * is not a tappable link in a stranger's chat.
 */
/** C0/C1 controls and the two Unicode line/paragraph separators. */
function isLineBreaking(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

/** Bidi marks, embeddings, overrides and isolates (ALM, LRM, RLM, LRE..RLO, LRI..PDI). */
function isBidiControl(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

export function neutralizeText(text: string, max: number): string {
  let cleaned = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isBidiControl(code)) continue;
    cleaned += isLineBreaking(code) ? " " : text[i];
  }
  cleaned = cleaned.split("://").join(`:/${ZERO_WIDTH_SPACE}/`);
  return clampUtf16(cleaned, max);
}

/**
 * Discord renders markdown in webhook content even with mentions off: a
 * symbol like "[claim](https://…)" would be a masked link. A backslash before
 * any punctuation renders that character literally there; Telegram (no
 * parse_mode) would print the backslash, so only the Discord flavor escapes.
 */
export function escapeDiscordMarkdown(text: string): string {
  return text.replace(/([\\*_~`|<>[\]#])/g, "\\$1");
}

function field(text: string, max: number, flavor: RenderFlavor): string {
  const neutral = neutralizeText(text, max);
  return flavor === "discord" ? escapeDiscordMarkdown(neutral) : neutral;
}

function link(baseUrl: string | undefined, path: string): string | null {
  return baseUrl ? `${baseUrl}${path}` : null;
}

/** Owner-ruling default (U6 rail, flip plan Stage 3): the hourly cap's fold line. */
function suppressedLine(n: number | undefined): string | null {
  return n && n > 0 ? `+${n} suppressed` : null;
}

function joinLines(lines: Array<string | null>): string {
  return lines.filter((l): l is string => l !== null && l !== "").join("\n");
}

/** One fired alert as a message (shape in the module doc). */
export function renderFireText(condition: string, payload: Record<string, unknown>, options: RenderOptions): string {
  const parts = describeFire(condition, payload);
  const name = field(parts.name, NAME_MAX, options.flavor);
  const sentence = field(parts.sentence, SENTENCE_MAX, options.flavor);
  const value = parts.value === null ? null : field(parts.value, NAME_MAX, options.flavor);
  return joinLines([
    `Nest alert — ${name}`,
    value === null ? sentence : `${sentence} · ${value}`,
    link(options.baseUrl, parts.path ?? "/notifications"),
    suppressedLine(options.suppressed),
  ]);
}

/** Owner ruling U6 default: more than DIGEST_THRESHOLD queued for one destination. */
export function renderDigestText(count: number, options: RenderOptions): string {
  return joinLines([
    `${count} alerts fired in the last minute — open Nest`,
    link(options.baseUrl, "/notifications"),
    suppressedLine(options.suppressed),
  ]);
}

/**
 * A user-requested test send. Owner-ruling default copy (U3 leaves the test
 * message open): names the wallet the destination is linked to.
 */
export function renderTestText(owner: string, options: RenderOptions): string {
  return joinLines([
    `Nest alert — test`,
    `Delivery for wallet ${shortenAddress(owner, 4)} works. Alerts will arrive here.`,
    link(options.baseUrl, "/notifications"),
  ]);
}
