/**
 * alerts/store — the client-side alert book (Alerts Center v1).
 *
 * docs/AURORA.md → "New features" P1 Alerts Center, shipped in Wave 3:
 * /notifications rebuilt into real alerting (price-cross, %-move,
 * volume-spike) with toast + inbox delivery, per-alert mute, and a header
 * bell that shows a mono count — never a dot.
 *
 * Contract (mirrors lib/receipts.ts, the Wave 3 sibling store):
 *   - localStorage key "nest-alerts-v1" — the key itself is versioned, and
 *     every record additionally carries `v: 1` so a future v2 can migrate.
 *   - capped at ALERTS_CAP (100), newest first by createdAt; parse re-asserts
 *     order and cap so external edits can't overflow us.
 *   - an alert is ONE-SHOT: firing stamps `firedAt` (+ the observed value)
 *     and moves the record from the active list to the fired inbox. Deleting
 *     is the only way out of either list; muting pauses evaluation without
 *     losing the record.
 *   - `seen` powers the header bell: fired-and-unseen records are the mono
 *     count; opening the Alerts Center marks them seen.
 *   - storage failures (private mode, quota) degrade silently — alerting is
 *     best-effort client-side v1, never a crash.
 *
 * The pure core (guards / parse / merge) is unit-tested in store.test.ts;
 * the storage shell is a thin window-guarded wrapper compatible with
 * useSyncExternalStore (stable snapshots, cross-tab "storage" events).
 * Evaluation lives in ./evaluate; the loop that runs it is
 * components/alerts/AlertsEngine.tsx, riding the SHARED pools cache
 * (lib/hooks/usePoolsData) — no poller of its own.
 */

export const ALERTS_STORAGE_KEY = "nest-alerts-v1";
export const ALERTS_CAP = 100;
export const ALERT_VERSION = 1;

export const ALERT_KINDS = ["price-cross", "pct-move", "volume-spike"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export type PriceCrossDirection = "above" | "below";

export interface AlertRecord {
  /** Record schema version (the storage key is versioned too). */
  v: typeof ALERT_VERSION;
  id: string;
  kind: AlertKind;
  /**
   * Identity of the watched pair inside the shared pools cache
   * (Pool.pool_name). Evaluation looks the pool up by this key; a pool that
   * falls out of the cached top list simply stops evaluating (shown as
   * "untracked" in the Alerts Center — never a silent lie).
   */
  poolName: string;
  /** Display symbols captured at creation, already in display order. */
  baseSymbol: string;
  quoteSymbol: string;
  /**
   * Threshold semantics per kind:
   *   price-cross  → USD price level; `direction` picks the side
   *   pct-move     → |24h Δ%| ≥ threshold (percent points)
   *   volume-spike → 24h volume USD ≥ threshold
   */
  threshold: number;
  /** price-cross only — which side of the level fires. */
  direction?: PriceCrossDirection;
  /**
   * price-cross only — the USD price observed when the alert was created.
   * Seeds the cross detector so an alert created with price already past the
   * level does NOT fire until the price genuinely crosses it.
   */
  baselineValue?: number;
  createdAt: number;
  /** Muted alerts stay in the active list but are skipped by evaluation. */
  muted: boolean;
  /** Epoch ms when the alert fired; undefined = still active. */
  firedAt?: number;
  /** Metric value observed at fire time (display only). */
  firedValue?: number;
  /** Fired-inbox read state — false/undefined counts toward the bell. */
  seen?: boolean;
}

/* ── Pure core ───────────────────────────────────────────────────────── */

function isOptionalFinite(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

/** Structural guard for one stored record; unknown shapes are dropped. */
export function isAlertRecord(value: unknown): value is AlertRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const kindOk = (ALERT_KINDS as readonly unknown[]).includes(r.kind);
  const directionOk =
    r.kind === "price-cross"
      ? r.direction === "above" || r.direction === "below"
      : r.direction === undefined;
  return (
    r.v === ALERT_VERSION &&
    kindOk &&
    typeof r.id === "string" &&
    r.id.length > 0 &&
    typeof r.poolName === "string" &&
    r.poolName.length > 0 &&
    typeof r.baseSymbol === "string" &&
    typeof r.quoteSymbol === "string" &&
    typeof r.threshold === "number" &&
    Number.isFinite(r.threshold) &&
    r.threshold > 0 &&
    directionOk &&
    isOptionalFinite(r.baselineValue) &&
    typeof r.createdAt === "number" &&
    Number.isFinite(r.createdAt) &&
    typeof r.muted === "boolean" &&
    isOptionalFinite(r.firedAt) &&
    isOptionalFinite(r.firedValue) &&
    isOptionalBoolean(r.seen)
  );
}

/**
 * Parse a raw localStorage payload: invalid JSON or a non-array yields [];
 * malformed entries are dropped; order is re-asserted newest-first (by
 * createdAt) and the cap re-applied.
 */
export function parseAlerts(raw: string | null | undefined): AlertRecord[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(isAlertRecord)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, ALERTS_CAP);
}

/** Prepend one alert: newest first, deduped by id, capped. */
export function withAlert(list: AlertRecord[], alert: AlertRecord): AlertRecord[] {
  return [alert, ...list.filter((a) => a.id !== alert.id)].slice(0, ALERTS_CAP);
}

/** Remove one alert by id (returns the same array when absent). */
export function withoutAlert(list: AlertRecord[], id: string): AlertRecord[] {
  const next = list.filter((a) => a.id !== id);
  return next.length === list.length ? list : next;
}

/**
 * Patch one alert by id. Returns the same array reference when the id is
 * absent, so no-op writes never churn subscribers.
 */
export function patchAlert(
  list: AlertRecord[],
  id: string,
  patch: Partial<Omit<AlertRecord, "v" | "id">>
): AlertRecord[] {
  let changed = false;
  const next = list.map((a) => {
    if (a.id !== id) return a;
    changed = true;
    return { ...a, ...patch };
  });
  return changed ? next : list;
}

/** Mark every fired record seen (bell → 0). Same reference when nothing to do. */
export function withFiredSeen(list: AlertRecord[]): AlertRecord[] {
  if (!list.some((a) => a.firedAt != null && a.seen !== true)) return list;
  return list.map((a) => (a.firedAt != null && a.seen !== true ? { ...a, seen: true } : a));
}

/** Drop every fired record (clear the inbox). Same reference when empty. */
export function withoutFired(list: AlertRecord[]): AlertRecord[] {
  const next = list.filter((a) => a.firedAt == null);
  return next.length === list.length ? list : next;
}

export interface NewAlertInput {
  kind: AlertKind;
  poolName: string;
  baseSymbol: string;
  quoteSymbol: string;
  threshold: number;
  direction?: PriceCrossDirection;
  baselineValue?: number;
}

/** Build a fresh record (id + timestamps) from creation-form input. */
export function buildAlert(input: NewAlertInput, createdAt: number = Date.now()): AlertRecord {
  const alert: AlertRecord = {
    v: ALERT_VERSION,
    id: `a-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    kind: input.kind,
    poolName: input.poolName,
    baseSymbol: input.baseSymbol,
    quoteSymbol: input.quoteSymbol,
    threshold: input.threshold,
    createdAt,
    muted: false,
  };
  if (input.kind === "price-cross") {
    alert.direction = input.direction ?? "above";
    if (input.baselineValue != null && Number.isFinite(input.baselineValue)) {
      alert.baselineValue = input.baselineValue;
    }
  }
  return alert;
}

/* ── Storage shell (browser only; useSyncExternalStore-compatible) ───── */

const EMPTY: AlertRecord[] = [];
let cache: AlertRecord[] | null = null;
const listeners = new Set<() => void>();
let storageBound = false;

function notify(): void {
  for (const listener of listeners) listener();
}

function write(next: AlertRecord[]): void {
  cache = next;
  try {
    window.localStorage.setItem(ALERTS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode / quota — the in-memory list still serves this session */
  }
  notify();
}

/** Apply a pure list transform; skips write + notify when nothing changed. */
function mutate(fn: (list: AlertRecord[]) => AlertRecord[]): void {
  if (typeof window === "undefined") return;
  const current = getAlertsSnapshot();
  const next = fn(current);
  if (next !== current) write(next);
}

/**
 * Current alerts, newest first. Stable reference between writes (safe as a
 * useSyncExternalStore snapshot). Returns [] on the server.
 */
export function getAlertsSnapshot(): AlertRecord[] {
  if (typeof window === "undefined") return EMPTY;
  if (cache === null) {
    try {
      cache = parseAlerts(window.localStorage.getItem(ALERTS_STORAGE_KEY));
    } catch {
      cache = EMPTY;
    }
  }
  return cache;
}

/** Server snapshot for useSyncExternalStore. */
export function getServerAlertsSnapshot(): AlertRecord[] {
  return EMPTY;
}

/**
 * Fired-and-unseen count — the header bell's mono number (primitive
 * snapshot; Object.is keeps it stable for useSyncExternalStore).
 */
export function getUnseenFiredCount(): number {
  let n = 0;
  for (const a of getAlertsSnapshot()) {
    if (a.firedAt != null && a.seen !== true) n += 1;
  }
  return n;
}

/** Subscribe to alert changes (this tab and, via "storage", others). */
export function subscribeAlerts(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageBound && typeof window !== "undefined") {
    storageBound = true;
    window.addEventListener("storage", (e) => {
      if (e.key === ALERTS_STORAGE_KEY || e.key === null) {
        cache = null;
        notify();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Create + persist one alert. Returns the record (null on the server). */
export function addAlert(input: NewAlertInput): AlertRecord | null {
  if (typeof window === "undefined") return null;
  const alert = buildAlert(input);
  mutate((list) => withAlert(list, alert));
  return alert;
}

export function deleteAlert(id: string): void {
  mutate((list) => withoutAlert(list, id));
}

export function setAlertMuted(id: string, muted: boolean): void {
  mutate((list) => patchAlert(list, id, { muted }));
}

/**
 * Stamp a fire. Idempotent: an already-fired alert is left untouched, so
 * echoes (cross-tab storage events, effect re-runs) can't double-fire.
 */
export function markAlertFired(id: string, value: number, firedAt: number = Date.now()): void {
  mutate((list) => {
    const target = list.find((a) => a.id === id);
    if (!target || target.firedAt != null) return list;
    return patchAlert(list, id, { firedAt, firedValue: value, seen: false });
  });
}

/** Mark the fired inbox read (bell count → 0). */
export function markFiredAlertsSeen(): void {
  mutate(withFiredSeen);
}

/** Irreversibly clear the fired history (active alerts stay). */
export function clearFiredAlerts(): void {
  mutate(withoutFired);
}
