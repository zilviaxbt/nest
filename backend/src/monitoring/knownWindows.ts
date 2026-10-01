import type { KnownWindow } from "./types";

/**
 * Recurring UTC windows that make the fleet look broken when it is not. Pure
 * clock: nothing here reads a metric, so a window can only ANNOTATE an alert
 * (owner-ruling default: annotate, never downgrade — a downgrade inside the
 * 50-minute snapshot window would hide a real crash for as long).
 */
export interface KnownWindowDef {
  readonly id: string;
  /** "HH:MM" UTC, inclusive. */
  readonly fromUtc: string;
  /** "HH:MM" UTC, exclusive. Earlier than fromUtc means the window wraps midnight. */
  readonly toUtc: string;
  readonly note: string;
}

// Owner-ruling defaults: the minutes are the owner's to confirm.
export const KNOWN_WINDOWS: readonly KnownWindowDef[] = [
  {
    id: "host-snapshot",
    fromUtc: "07:00",
    toUtc: "07:50",
    note: "HostDudes host-side VM snapshot; guest disk writes freeze; flushes take 5–12 min; not an outage",
  },
  {
    id: "pg-dump",
    fromUtc: "00:30",
    toUtc: "05:45",
    note: "nightly dump lock window; no schema deploys",
  },
];

/** "HH:MM" → minutes after 00:00 UTC; throws on a malformed definition. */
function minuteOfDay(hhmm: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  const h = m ? Number(m[1]) : NaN;
  const min = m ? Number(m[2]) : NaN;
  if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) {
    throw new Error(`known window time must be "HH:MM" UTC, got ${JSON.stringify(hhmm)}`);
  }
  return h * 60 + min;
}

/** True when `nowMs` falls inside [fromUtc, toUtc) on its UTC day (wrapping past midnight when to < from). */
export function isWindowActive(def: KnownWindowDef, nowMs: number): boolean {
  const from = minuteOfDay(def.fromUtc);
  const to = minuteOfDay(def.toUtc);
  if (from === to) return false;
  const d = new Date(nowMs);
  const now = d.getUTCHours() * 60 + d.getUTCMinutes();
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** Every known window with its `active` flag at `nowMs` (the chain.windows[] shape). */
export function knownWindowsAt(
  nowMs: number,
  defs: readonly KnownWindowDef[] = KNOWN_WINDOWS,
): KnownWindow[] {
  return defs.map((def) => ({
    id: def.id,
    fromUtc: def.fromUtc,
    toUtc: def.toUtc,
    active: isWindowActive(def, nowMs),
    note: def.note,
  }));
}

/** Only the windows active at `nowMs`. */
export function activeWindows(
  nowMs: number,
  defs: readonly KnownWindowDef[] = KNOWN_WINDOWS,
): KnownWindow[] {
  return knownWindowsAt(nowMs, defs).filter((w) => w.active);
}

/**
 * Append the active windows to an alert message without touching its level:
 * " [inside the host-snapshot window 07:00–07:50Z — HostDudes …]". Returns the
 * message unchanged when no window is active.
 */
export function annotateWithWindows(message: string, active: readonly KnownWindow[]): string {
  let out = message;
  for (const w of active) {
    if (!w.active) continue;
    out += ` [inside the ${w.id} window ${w.fromUtc}–${w.toUtc}Z — ${w.note}]`;
  }
  return out;
}
