/**
 * Canonical relative-time formatting.
 *
 * Nine local `timeAgo`/`formatAge` helpers existed, differing along four
 * independent axes: whether " ago" is appended, whether seconds are shown,
 * whether the top unit is hours/days/months, and what a missing or future
 * timestamp reads as. Those are the options below — one function covers all
 * nine exactly.
 */

import { EM_DASH } from "./number";

export type TimeAgoOptions = {
  /** Append " ago". Defaults to true; false gives the bare "5m" age form. */
  suffix?: boolean;
  /** Smallest unit shown. "m" reports anything under a minute as `nowLabel`. */
  minUnit?: "s" | "m";
  /** Largest unit shown. "h" never rolls over to days; "mo" adds a 30-day tier. */
  maxUnit?: "h" | "d" | "mo";
  /** Rendered for a missing or unparseable timestamp. Defaults to "—". */
  invalid?: string;
  /** Rendered for a present/future timestamp. Defaults to "just now". */
  nowLabel?: string;
  /** Clock override. Defaults to `Date.now()`; set it to make output testable. */
  nowMs?: number;
};

function toEpochMs(value: string | number | Date | null | undefined): number | null {
  if (value == null || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Relative age of a timestamp. Numbers are epoch milliseconds — the explorer's
 * `timeAgo` takes unix seconds and is not interchangeable without a `* 1000`.
 *
 * Reproduces:
 *  - defaults: BridgeMonitorClient:33, LiveFeedClient:25, PairDetailClient:169
 *  - `{ maxUnit: "h" }`: LatestTradeWidget:25
 *  - `{ maxUnit: "mo" }`: WalletClient:95
 *  - `{ suffix: false }`: ChartInsightsPanel:32
 *  - `{ minUnit: "m", nowLabel: "now", invalid: "" }`: NewsWidget:38
 *  - `{ minUnit: "m", maxUnit: "mo", invalid: "" }`: LaunchesClient:101
 *  - `{ suffix: false, minUnit: "m", maxUnit: "mo", nowLabel: "now" }`:
 *    PairTable:499
 *
 * Future timestamps always read as `nowLabel`; the variants that omitted that
 * guard emitted negative counts like "-3s ago".
 */
export function formatTimeAgo(
  value: string | number | Date | null | undefined,
  options?: TimeAgoOptions
): string {
  const ms = toEpochMs(value);
  if (ms == null) return options?.invalid ?? EM_DASH;

  const nowLabel = options?.nowLabel ?? "just now";
  const diff = (options?.nowMs ?? Date.now()) - ms;
  if (diff < 0) return nowLabel;

  const tail = options?.suffix === false ? "" : " ago";
  const maxUnit = options?.maxUnit ?? "d";
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);

  if (options?.minUnit === "m") {
    if (minutes < 1) return nowLabel;
  } else if (seconds < 60) {
    return `${seconds}s${tail}`;
  }

  if (minutes < 60) return `${minutes}m${tail}`;
  const hours = Math.floor(minutes / 60);
  if (maxUnit === "h" || hours < 24) return `${hours}h${tail}`;
  const days = Math.floor(hours / 24);
  if (maxUnit === "mo" && days >= 30) return `${Math.floor(days / 30)}mo${tail}`;
  return `${days}d${tail}`;
}
