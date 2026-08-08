/**
 * Nest Alerts — domain models for the backend-owned alerts subsystem.
 *
 * Timestamps are unix SECONDS (repo-wide BIGINT convention). `owner` is the
 * checksummed wallet exactly as the session layer presents it; `target` is a
 * lowercased address ('' for GLOBAL rules). Params/payloads are plain JSON
 * objects — one zod schema per condition validates them at the edges.
 * See docs/nest-alerts-architecture.md §3.
 */

/** What a rule watches. GLOBAL rules have no target ('' in storage). */
export type AlertTargetType = "WALLET" | "TOKEN" | "PAIR" | "GLOBAL";

/** Delivery channels. WEB_PUSH is reserved by the design, not implemented. */
export type AlertChannel = "INBOX" | "EMAIL" | "SMS";

/** Channels that need a stored contact (INBOX is implicit — the wallet itself). */
export type AlertContactChannel = "EMAIL" | "SMS";

export interface AlertRule {
  id: number;
  owner: string;
  targetType: AlertTargetType;
  /** Lowercased watched address; '' for GLOBAL rules. */
  target: string;
  /** Condition key, e.g. WALLET_ANY_TX / TOKEN_WHALE_TRADE / TOKEN_PRICE_CROSS. */
  condition: string;
  /** Condition-specific parameters (validated by the per-condition zod schema). */
  params: Record<string, unknown>;
  /**
   * Optional display name for the target, captured from the picker at creation
   * ("CASHCAT / WETH"). USER-SUPPLIED TEXT — scrubbed and length-capped on
   * write; null when the creator supplied none. It exists so a rule reads as
   * itself on a second device and after any client cache rotates: the address
   * is the identity, this is only how it is spelled to a human.
   */
  label: string | null;
  channels: AlertChannel[];
  enabled: boolean;
  /** One-shot rules disable themselves inside the fire transaction. */
  oneShot: boolean;
  /**
   * Seconds between fires. Never below config.alerts.cooldownFloorSec — the
   * repository clamps every write (create and patch), so a stored rule cannot
   * sit under the floor.
   */
  cooldownSec: number;
  createdAt: number;
  updatedAt: number;
  /** Per-rule floor: the evaluator never fires on block < createdBlock. */
  createdBlock: number;
  lastFiredAt: number | null;
  fireCount: number;
}

/** Insert shape for {@link AlertRule} — ids and fire bookkeeping are storage-owned. */
export interface NewAlertRule {
  owner: string;
  targetType: AlertTargetType;
  /** Watched address (any case — lowercased on write); '' or omitted for GLOBAL. */
  target: string;
  condition: string;
  params: Record<string, unknown>;
  /** Display name from the picker; already scrubbed/capped by the caller. */
  label?: string | null;
  /** Defaults to ["INBOX"]. */
  channels?: AlertChannel[];
  /** Defaults to true. */
  enabled?: boolean;
  /** Defaults to false. */
  oneShot?: boolean;
  /**
   * Defaults to 60. The repository clamps to config.alerts.cooldownFloorSec on
   * write — callers pass the user's value as-is.
   */
  cooldownSec?: number;
  createdAt: number;
  createdBlock: number;
}

/** Owner-editable fields; undefined leaves a field untouched. */
export interface AlertRulePatch {
  params?: Record<string, unknown>;
  channels?: AlertChannel[];
  enabled?: boolean;
  oneShot?: boolean;
  /** Clamped to config.alerts.cooldownFloorSec by the repository on write. */
  cooldownSec?: number;
  /** Stamped onto updated_at. */
  updatedAt: number;
}

/**
 * Side memory: compare stored `lastSide` to the current side and fire on change
 * only. A missing row means "unarmed".
 *
 * What the first observation does differs by condition kind, deliberately:
 * a CROSSING (TOKEN_PRICE_CROSS) writes state silently and never fires — a
 * level already passed is not a crossing — while a LEVEL condition
 * (TOKEN_PCT_MOVE / TOKEN_VOLUME, SnapshotWatcher) fires when that first
 * observation already satisfies the threshold, which is the normal case for a
 * rule made against a token the user is looking at.
 */
export interface AlertRuleState {
  ruleId: number;
  lastValue: number | null;
  lastSide: string | null;
  aux: Record<string, unknown> | null;
  updatedAt: number;
}

export interface AlertNotification {
  id: number;
  ruleId: number;
  owner: string;
  condition: string;
  firedAt: number;
  blockNumber: number;
  payload: Record<string, unknown>;
  read: boolean;
}

/** Insert shape for {@link AlertNotification} — id/read are storage-owned. */
export interface NewAlertNotification {
  ruleId: number;
  owner: string;
  condition: string;
  firedAt: number;
  blockNumber: number;
  payload: Record<string, unknown>;
}

export interface AlertContact {
  owner: string;
  channel: AlertContactChannel;
  destination: string;
  verified: boolean;
  createdAt: number;
}
