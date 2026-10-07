/**
 * receipts — persistent swap receipts + the Activity store.
 *
 * docs/AURORA.md → "New features" P1 "Transaction receipts / Activity tab"
 * (the Coinbase-class trust artifact), shipped in Wave 3 with the swap
 * grammar. When an execution settles (completed OR failed) the progress
 * tracker writes one receipt here; the Activity panel under the account menu
 * reads them back with status timeline + internal explorer links.
 *
 * Contract:
 *   - localStorage key "nest-receipts-v1" — the key itself is versioned, and
 *     every record additionally carries `v: 1` so a future v2 can migrate.
 *   - capped at RECEIPTS_CAP (100), newest first; re-settling the same swap
 *     id replaces the old record and moves it to the front.
 *   - records are display artifacts: amounts are human-unit decimal STRINGS
 *     exactly as shown at settle time — never used for math.
 *   - storage failures (private mode, quota) degrade silently: swaps must
 *     never fail because a receipt could not be written.
 *
 * The pure core (parse / merge / build) is unit-tested in lib/receipts.test.ts;
 * the storage shell is a thin, window-guarded wrapper compatible with
 * useSyncExternalStore (stable snapshots, cross-tab "storage" events).
 */

import type { ExecutionState } from "@/lib/swap/hooks/useSwapExecution";
import type { NestSwapQuote } from "@/lib/swap/types";
import { formatTokenAmount } from "@/lib/swap/format";

export const RECEIPTS_STORAGE_KEY = "nest-receipts-v1";
export const RECEIPTS_CAP = 100;
export const RECEIPT_VERSION = 1;

export type ReceiptStatus = "completed" | "failed";

export interface SwapReceipt {
  /** Record schema version (the storage key is versioned too). */
  v: typeof RECEIPT_VERSION;
  /** Unique id — the backend swapId, or a local id for pre-submit failures. */
  id: string;
  kind: "swap";
  status: ReceiptStatus;
  /** Epoch ms when the swap settled (completed or failed). */
  settledAt: number;
  tokenInSymbol: string;
  tokenOutSymbol: string;
  chainInId: number;
  chainOutId: number;
  /** Human-unit decimal string as displayed at settle time (display only). */
  amountIn: string;
  /** Actual received amount when known (completed swaps). */
  amountOut?: string;
  /** Nest interface fee exactly as quoted, e.g. "0.15%". */
  feeDisplay?: string;
  /** Estimated Nest fee in USD, e.g. "0.12". */
  feeUsd?: string;
  /** Estimated network cost in USD, e.g. "0.42". */
  networkCostUsd?: string;
  sourceHash?: string;
  /** Destination hash when it differs from the source (cross-chain). */
  destinationHash?: string;
  /** Failure reason (status "failed"). */
  error?: string;
}

/* ── Pure core ───────────────────────────────────────────────────────── */

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

/** Structural guard for one stored record; unknown shapes are dropped. */
export function isSwapReceipt(value: unknown): value is SwapReceipt {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    r.v === RECEIPT_VERSION &&
    r.kind === "swap" &&
    typeof r.id === "string" &&
    r.id.length > 0 &&
    (r.status === "completed" || r.status === "failed") &&
    typeof r.settledAt === "number" &&
    Number.isFinite(r.settledAt) &&
    typeof r.tokenInSymbol === "string" &&
    typeof r.tokenOutSymbol === "string" &&
    typeof r.chainInId === "number" &&
    typeof r.chainOutId === "number" &&
    typeof r.amountIn === "string" &&
    isOptionalString(r.amountOut) &&
    isOptionalString(r.feeDisplay) &&
    isOptionalString(r.feeUsd) &&
    isOptionalString(r.networkCostUsd) &&
    isOptionalString(r.sourceHash) &&
    isOptionalString(r.destinationHash) &&
    isOptionalString(r.error)
  );
}

/**
 * Parse a raw localStorage payload into valid receipts: invalid JSON or a
 * non-array yields []; malformed entries are dropped; order is re-asserted
 * newest-first and the cap re-applied (external edits can't overflow us).
 */
export function parseReceipts(raw: string | null | undefined): SwapReceipt[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(isSwapReceipt)
    .sort((a, b) => b.settledAt - a.settledAt)
    .slice(0, RECEIPTS_CAP);
}

/**
 * Merge one receipt into a list: newest first, deduped by id (a re-settled
 * swap replaces its old record and moves to the front), capped.
 */
export function withReceipt(list: SwapReceipt[], receipt: SwapReceipt): SwapReceipt[] {
  return [receipt, ...list.filter((r) => r.id !== receipt.id)].slice(0, RECEIPTS_CAP);
}

/**
 * Build the receipt for a settled execution. Returns null while the execution
 * is still in flight or when there is no quote to describe the trade.
 */
export function receiptFromExecution(
  state: ExecutionState,
  quote: NestSwapQuote | null | undefined,
  settledAt: number = Date.now()
): SwapReceipt | null {
  if (state.phase !== "completed" && state.phase !== "failed") return null;
  if (!quote) return null;
  const completed = state.phase === "completed";

  const receipt: SwapReceipt = {
    v: RECEIPT_VERSION,
    id:
      state.swapId ??
      `local-${settledAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    kind: "swap",
    status: completed ? "completed" : "failed",
    settledAt,
    tokenInSymbol: quote.tokenIn.symbol,
    tokenOutSymbol: quote.tokenOut.symbol,
    chainInId: quote.sourceChainId,
    chainOutId: quote.destinationChainId,
    amountIn: quote.formattedAmountIn,
  };
  if (completed && state.actualAmountOut !== undefined) {
    receipt.amountOut = formatTokenAmount(
      state.actualAmountOut,
      quote.tokenOut.decimals
    );
  }
  if (quote.nestFeeDisplay) receipt.feeDisplay = quote.nestFeeDisplay;
  if (quote.estimatedNestFeeUsd) receipt.feeUsd = quote.estimatedNestFeeUsd;
  if (quote.estimatedNetworkCostUsd) receipt.networkCostUsd = quote.estimatedNetworkCostUsd;
  if (state.sourceHash) receipt.sourceHash = state.sourceHash;
  if (state.destinationHash && state.destinationHash !== state.sourceHash) {
    receipt.destinationHash = state.destinationHash;
  }
  if (!completed && state.error) receipt.error = state.error;
  return receipt;
}

/* ── Storage shell (browser only; useSyncExternalStore-compatible) ───── */

const EMPTY: SwapReceipt[] = [];
let cache: SwapReceipt[] | null = null;
const listeners = new Set<() => void>();
let storageBound = false;

function notify(): void {
  for (const listener of listeners) listener();
}

function write(next: SwapReceipt[]): void {
  cache = next;
  try {
    window.localStorage.setItem(RECEIPTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode / quota — the in-memory list still serves this session */
  }
  notify();
}

/**
 * Current receipts, newest first. Stable reference between writes, so it is
 * safe as a `useSyncExternalStore` snapshot. Returns [] on the server.
 */
export function getReceiptsSnapshot(): SwapReceipt[] {
  if (typeof window === "undefined") return EMPTY;
  if (cache === null) {
    try {
      cache = parseReceipts(window.localStorage.getItem(RECEIPTS_STORAGE_KEY));
    } catch {
      cache = EMPTY;
    }
  }
  return cache;
}

/** Server snapshot for useSyncExternalStore. */
export function getServerReceiptsSnapshot(): SwapReceipt[] {
  return EMPTY;
}

/** Subscribe to receipt changes (this tab and, via "storage", others). */
export function subscribeReceipts(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (e) => {
      if (e.key === RECEIPTS_STORAGE_KEY || e.key === null) {
        cache = null;
        notify();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Persist one receipt (dedupe + cap applied). No-op on the server. */
export function addReceipt(receipt: SwapReceipt): void {
  if (typeof window === "undefined") return;
  write(withReceipt(getReceiptsSnapshot(), receipt));
}

/** Irreversibly clear the local receipt history. */
export function clearReceipts(): void {
  if (typeof window === "undefined") return;
  cache = EMPTY;
  try {
    window.localStorage.removeItem(RECEIPTS_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  notify();
}
