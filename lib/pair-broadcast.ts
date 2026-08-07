/**
 * pair-broadcast — the My Nest focused-pair mechanic (docs/AURORA.md →
 * "Widget chrome" FOCUSED-PAIR BROADCAST; "New features" P2; Aerie graft:
 * "the one OS mechanic worth keeping, without the OS costume").
 *
 * Mechanism, end to end:
 *   1. ⌘/Ctrl+1–9 (or the palette's "> focus chart N" action) asks the board
 *      to focus its Nth chart widget — dispatched here as FOCUS_CHART_EVENT
 *      so the palette never imports the board tree.
 *   2. The board client owns focus state; the focused chart's frame carries
 *      the heat edge (depth means attention, never decoration).
 *   3. The focused chart announces its pair as PAIR_BROADCAST_EVENT; sibling
 *      widgets that can retarget listen (the swap widget reseeds its ticket;
 *      additional charts may follow the same event later).
 *
 * Opt-in and unobtrusive by construction: nothing here runs until the
 * shortcut/action fires, and every payload is validated before delivery —
 * a malformed CustomEvent from anywhere is dropped, never dispatched to
 * subscribers.
 *
 * The pure parts (hotkey parsing, payload guard, address picking, the
 * focusable-chart registry) are node-testable in pair-broadcast.test.ts.
 */

/** Asks the mounted board to focus chart N (detail: { index }). */
export const FOCUS_CHART_EVENT = "nest:focus-chart";
/** The focused chart's pair, announced to sibling widgets (detail: PairBroadcast). */
export const PAIR_BROADCAST_EVENT = "nest:pair-broadcast";

/** Boards expose at most this many chart slots to ⌘N / the palette. */
export const MAX_FOCUS_CHARTS = 9;

export interface PairBroadcast {
  /** Originating widget id ("chart", "chart-2", …). */
  source: string;
  /** Raw pool identifier (the API's pool_name). */
  poolName: string;
  /** URL-encoded pool id, as used by /pair/<poolAddress>. */
  poolAddress: string;
  baseSymbol: string;
  quoteSymbol: string;
  /** Base-token ERC-20 contract (0x + 40 hex) when known — the swap reseed target. */
  tokenAddress: string | null;
  chainId: number;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const STR_MAX = 200;

function isBoundedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= STR_MAX;
}

/** Structural guard for broadcast payloads (drops anything malformed). */
export function isPairBroadcast(value: unknown): value is PairBroadcast {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (!isBoundedString(v.source)) return false;
  if (!isBoundedString(v.poolName)) return false;
  if (!isBoundedString(v.poolAddress)) return false;
  if (!isBoundedString(v.baseSymbol)) return false;
  if (!isBoundedString(v.quoteSymbol)) return false;
  if (v.tokenAddress !== null && !(typeof v.tokenAddress === "string" && ADDRESS_RE.test(v.tokenAddress))) {
    return false;
  }
  if (typeof v.chainId !== "number" || !Number.isInteger(v.chainId) || v.chainId <= 0) return false;
  return true;
}

/** First candidate that is a real 0x contract address, else null. */
export function pickTokenAddress(...candidates: Array<string | null | undefined>): string | null {
  for (const c of candidates) {
    const v = c?.trim();
    if (v && ADDRESS_RE.test(v)) return v;
  }
  return null;
}

/**
 * ⌘1–9 / Ctrl+1–9 → chart index, else null. Requires meta or ctrl (not alt,
 * not shift — shifted digit keys report punctuation anyway) so the plain
 * digit row keeps typing. NOTE: some browsers reserve Ctrl/⌘+digit for tab
 * switching at the OS level; the palette's "> focus chart N" actions are the
 * always-available path.
 */
export function parseChartHotkey(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): number | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  if (!/^[1-9]$/.test(e.key)) return null;
  return Number(e.key);
}

/* ── Window-event plumbing (no-ops on the server) ────────────────────── */

export function dispatchFocusChart(index: number): void {
  if (typeof window === "undefined") return;
  if (!Number.isInteger(index) || index < 1 || index > MAX_FOCUS_CHARTS) return;
  window.dispatchEvent(new CustomEvent(FOCUS_CHART_EVENT, { detail: { index } }));
}

/** Subscribe to focus-chart requests. Returns the unsubscribe function. */
export function onFocusChart(handler: (index: number) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (e: Event) => {
    const index = (e as CustomEvent<{ index?: unknown }>).detail?.index;
    if (typeof index === "number" && Number.isInteger(index) && index >= 1 && index <= MAX_FOCUS_CHARTS) {
      handler(index);
    }
  };
  window.addEventListener(FOCUS_CHART_EVENT, listener);
  return () => window.removeEventListener(FOCUS_CHART_EVENT, listener);
}

/** Announce the focused pair. Invalid payloads are dropped silently. */
export function broadcastPair(payload: PairBroadcast): void {
  if (typeof window === "undefined") return;
  if (!isPairBroadcast(payload)) return;
  window.dispatchEvent(new CustomEvent(PAIR_BROADCAST_EVENT, { detail: payload }));
}

/** Subscribe to validated pair broadcasts. Returns the unsubscribe function. */
export function onPairBroadcast(handler: (payload: PairBroadcast) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<unknown>).detail;
    if (isPairBroadcast(detail)) handler(detail);
  };
  window.addEventListener(PAIR_BROADCAST_EVENT, listener);
  return () => window.removeEventListener(PAIR_BROADCAST_EVENT, listener);
}

/* ── Focusable-chart registry ────────────────────────────────────────── */
/* The palette builds its "> focus chart N" rows from this count so the
 * actions exist exactly when a board with charts is mounted ("every control
 * is real or absent"). The board client registers on mount, zero on unmount. */

let focusableCharts = 0;
const registryListeners = new Set<() => void>();

export function setFocusableCharts(count: number): void {
  const next = Number.isInteger(count) ? Math.min(Math.max(count, 0), MAX_FOCUS_CHARTS) : 0;
  if (next === focusableCharts) return;
  focusableCharts = next;
  for (const fn of registryListeners) fn();
}

export function getFocusableCharts(): number {
  return focusableCharts;
}

/** Server snapshot for useSyncExternalStore. */
export function getFocusableChartsServer(): number {
  return 0;
}

export function subscribeFocusableCharts(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}
