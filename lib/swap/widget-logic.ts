/**
 * Pure, framework-free logic for the swap widget.
 *
 * Kept separate from the React components so the interaction decisions (primary
 * button state, MAX with gas reserve, slippage <-> percent) are unit-testable in
 * a node environment without a DOM. No floating-point math is used for token
 * base-unit quantities.
 */

import { formatUnits } from "viem";
import { formatUsdCentsFloor } from "@/lib/format";
import { ETHEREUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from "./constants";
import { regionButtonLabel } from "./region-copy";
import type { SwapErrorToken } from "./types";

export type PrimaryButtonIntent = "connect" | "review" | "disabled";

/** The ticket is region-blocked on this token (display symbol; may be null). */
export interface RegionBlock {
  symbol: string | null;
}

export interface PrimaryButtonInput {
  isConnected: boolean;
  hasTokenOut: boolean;
  hasValidAmount: boolean;
  quoteReady: boolean;
  loading: boolean;
  hasUnacknowledgedWarnings: boolean;
  crossChain: boolean;
  insufficientBalance?: boolean;
  /** Set when either side is a Stock Token this viewer may not swap. Outranks every other state. */
  regionBlock?: RegionBlock | null;
}

export interface PrimaryButtonState {
  label: string;
  disabled: boolean;
  intent: PrimaryButtonIntent;
}

/**
 * Resolve the primary action button's label + enabled state from the current
 * widget state. This mirrors the familiar Uniswap/CoW button progression.
 * Labels are sentence case — uppercase (and Title Case) never on buttons
 * (docs/AURORA.md → Typography).
 *
 * The region block comes first, above "Connect wallet": connecting cannot make
 * the swap possible (PROPOSED precedence, docs/AURORA.md 2026-10-07).
 */
export function resolvePrimaryButton(input: PrimaryButtonInput): PrimaryButtonState {
  if (input.regionBlock) {
    return { label: regionButtonLabel(input.regionBlock.symbol), disabled: true, intent: "disabled" };
  }
  if (!input.isConnected) {
    return { label: "Connect wallet", disabled: false, intent: "connect" };
  }
  if (!input.hasTokenOut) {
    return { label: "Select a token", disabled: true, intent: "disabled" };
  }
  if (!input.hasValidAmount) {
    return { label: "Enter an amount", disabled: true, intent: "disabled" };
  }
  if (input.insufficientBalance) {
    return { label: "Insufficient balance", disabled: true, intent: "disabled" };
  }
  if (input.loading) {
    return { label: "Fetching best price…", disabled: true, intent: "disabled" };
  }
  if (!input.quoteReady) {
    return { label: "Route unavailable", disabled: true, intent: "disabled" };
  }
  if (input.hasUnacknowledgedWarnings) {
    return { label: "Acknowledge warnings", disabled: true, intent: "disabled" };
  }
  return {
    label: input.crossChain ? "Review cross-chain swap" : "Review swap",
    disabled: false,
    intent: "review",
  };
}

/**
 * The ticket's region state from its two sides, input first, then output
 * (Uniswap's useGeoRestrictedTokenSymbol precedence). A side is restricted when
 * the token route flagged it for this viewer or the server refused it with a 451.
 */
export function resolveRegionBlock(
  tokenIn: { symbol: string; restricted: boolean } | null,
  tokenOut: { symbol: string; restricted: boolean } | null
): RegionBlock | null {
  if (tokenIn?.restricted) return { symbol: tokenIn.symbol };
  if (tokenOut?.restricted) return { symbol: tokenOut.symbol };
  return null;
}

function isSwapErrorToken(v: unknown): v is SwapErrorToken {
  if (!v || typeof v !== "object") return false;
  const t = v as Record<string, unknown>;
  return typeof t.chainId === "number" && typeof t.address === "string" && (t.symbol === null || typeof t.symbol === "string");
}

/**
 * A REGION_RESTRICTED server refusal, from whatever was thrown (duck-typed on
 * `code`, so it works on a SwapClientError without importing the client). The
 * token is null when the 451 did not name one.
 */
export function regionRefusalFrom(e: unknown): { token: SwapErrorToken | null } | null {
  if (!e || typeof e !== "object") return null;
  if ((e as { code?: unknown }).code !== "REGION_RESTRICTED") return null;
  const token = (e as { token?: unknown }).token;
  return { token: isSwapErrorToken(token) ? token : null };
}

/** Native-token amount (human units) reserved for gas when using MAX. */
export const NATIVE_GAS_RESERVE = 0.0005;

/**
 * Compute the MAX spendable amount (human decimal string) for a token balance.
 * For native tokens a small reserve is withheld for gas so the swap can still be
 * broadcast. Never returns a negative value.
 */
export function computeMaxAmount(
  balance: number,
  isNative: boolean,
  reserve: number = NATIVE_GAS_RESERVE
): string {
  if (!Number.isFinite(balance) || balance <= 0) return "0";
  const spendable = isNative ? balance - reserve : balance;
  if (spendable <= 0) return "0";
  // FLOOR to 8 decimals — never round. toFixed rounds to nearest, and when
  // the 9th decimal rounded UP, MAX filled an amount a hair above the real
  // balance and the (correct) sufficiency check rejected the user's own MAX
  // button with "Insufficient balance" (owner-reported, 2026-08-24). Flooring
  // may leave dust below 1e-8 unspent; it can never overshoot.
  const floored = Math.floor(spendable * 1e8) / 1e8;
  if (floored <= 0) return "0";
  return trimTrailingZeros(floored.toFixed(8));
}

function trimTrailingZeros(s: string): string {
  if (!s.includes(".")) return s;
  return s.replace(/0+$/, "").replace(/\.$/, "");
}

/** Basis points -> percent display string, e.g. 50 -> "0.5". */
export function bpsToPercentInput(bps: number): string {
  return trimTrailingZeros((bps / 100).toFixed(2));
}

/**
 * Percent string -> basis points, clamped to [1, maxBps]. Returns null for
 * invalid input so the caller can ignore it and keep the previous value.
 */
export function percentToBps(percent: string, maxBps: number): number | null {
  const trimmed = percent.trim();
  if (trimmed === "" || !/^\d*\.?\d*$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) return null;
  const bps = Math.round(value * 100);
  if (bps < 1) return 1;
  if (bps > maxBps) return maxBps;
  return bps;
}

/** True when the trade crosses chains (source chain !== destination chain). */
export function isCrossChain(inChainId: number, outChainId: number): boolean {
  return inChainId !== outChainId;
}

/** Human-readable network name for the swap chains. */
export function networkName(chainId: number): string {
  if (chainId === ETHEREUM_CHAIN_ID) return "Ethereum";
  if (chainId === ROBINHOOD_CHAIN_ID) return "Robinhood Chain";
  return `Chain ${chainId}`;
}

/** Short network label for compact badges. */
export function networkShort(chainId: number): string {
  if (chainId === ETHEREUM_CHAIN_ID) return "Ethereum";
  if (chainId === ROBINHOOD_CHAIN_ID) return "Robinhood";
  return `#${chainId}`;
}

/**
 * Format a raw balance number for compact display next to the token pill.
 * Display-only; never used for on-chain math.
 */
export function formatBalanceDisplay(balance: number | undefined): string {
  if (balance === undefined || !Number.isFinite(balance)) return "0";
  if (balance === 0) return "0";
  if (balance < 0.0001) return "<0.0001";
  if (balance < 1) return trimTrailingZeros(balance.toFixed(6));
  if (balance < 1000) return trimTrailingZeros(balance.toFixed(4));
  return balance.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Convert a base-unit balance string to a human number for display/MAX. */
export function baseUnitsToNumber(base: string, decimals: number): number {
  try {
    return Number(formatUnits(BigInt(base), decimals));
  } catch {
    return 0;
  }
}

/**
 * Format a USD amount for display, e.g. 15.132 -> "$15.13". Sub-cent positive
 * values collapse to "<$0.01". Returns undefined for unknown/invalid values so
 * callers can render nothing rather than a misleading "$0.00".
 */
export function formatUsd(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return formatUsdCentsFloor(value);
}

/**
 * Derive per-side USD display values from whatever token prices are known. USD
 * value is (approximately) conserved across a swap, so when only one side's
 * price is available we mirror it to the other side.
 *
 * An IDLE ticket (nothing entered) reads "$0" on both sides rather than blank:
 * zero of anything is worth zero, so that is arithmetic, not a guess, and it
 * gives the ticket the resting readout traders expect. The moment an amount IS
 * entered the honesty rule takes over — the receive side stays BLANK while its
 * quote is in flight, because a pending value is unknown, not zero.
 */
export function computeUsdValues(input: {
  amountIn?: number;
  amountOut?: number;
  priceInUsd?: number;
  priceOutUsd?: number;
}): { usdIn?: string; usdOut?: string } {
  const { amountIn, amountOut, priceInUsd, priceOutUsd } = input;
  const rawIn =
    amountIn !== undefined && priceInUsd !== undefined ? amountIn * priceInUsd : undefined;
  const rawOut =
    amountOut !== undefined && priceOutUsd !== undefined ? amountOut * priceOutUsd : undefined;
  const idle = amountIn === undefined || amountIn === 0;
  if (idle) {
    const zero = formatUsd(0);
    return { usdIn: zero, usdOut: zero };
  }
  return {
    usdIn: formatUsd(rawIn ?? rawOut),
    usdOut: amountOut !== undefined ? formatUsd(rawOut ?? rawIn) : undefined,
  };
}
