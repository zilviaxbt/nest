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
export type AlertChannel = "INBOX" | "EMAIL" | "SMS" | "TELEGRAM" | "DISCORD";

/** Channels that need a stored contact (INBOX is implicit — the wallet itself). */
export type AlertContactChannel = "EMAIL" | "SMS" | "TELEGRAM" | "DISCORD";

/**
 * The channels a wallet links for itself (Telegram deep link, pasted Discord
 * webhook). Delivery on them is contact-driven: a deliverable contact receives
 * every fire of its owner, whatever `rule.channels` says.
 */
export type AlertExternalChannel = "TELEGRAM" | "DISCORD";

/**
 * Why delivery to a contact paused. `blocked`: the Telegram user blocked or
 * removed the bot. `revoked`: the platform says the destination is gone for
 * good (Discord webhook deleted or its token reset, lost channel permissions,
 * Telegram chat not found). `unreachable`: transient failures reached
 * ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS in a row. Only a re-link clears one.
 */
export type AlertContactSuspendReason = "blocked" | "revoked" | "unreachable";

/**
 * Outcome of one channel for one fire. `queued`: handed to the durable outbox
 * (the external channels never send on the fire path).
 */
export type DeliveryStatus = "delivered" | "queued" | "disabled" | "skipped" | "failed";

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
  /**
   * STORED form, never served: the plain chat id for TELEGRAM,
   * `enc:v1:<sealed>` for DISCORD (open it with contactCrypto). Display goes
   * through `label` / `meta` (see backend/src/alerts/contactView.ts).
   */
  destination: string;
  /** sha256 hex of the plaintext destination — the only destination lookup key. */
  destinationHash: string | null;
  verified: boolean;
  /** When this destination was linked (a re-link restamps it). */
  createdAt: number;
  /** Platform display name: Telegram "@username", Discord webhook name. Scrubbed text. */
  label: string | null;
  /** The owner's On/Off (Telegram /stop clears it). */
  enabled: boolean;
  suspendedAt: number | null;
  suspendReason: AlertContactSuspendReason | null;
  /** Last successful send, accurate to a minute (the write is change-gated). */
  lastDeliveredAt: number | null;
  /** Consecutive transient failures since the last success. */
  failStreak: number;
  /** Hash of the pending Discord verification code; null once verified. */
  verifyCodeHash: string | null;
  verifyExpiresAt: number | null;
  verifyAttempts: number;
  /** Non-secret platform ids/names (Discord webhookId/guildId/channelId/name). */
  meta: Record<string, unknown>;
}

/** Write shape for linking a destination (Telegram /start, Discord paste). */
export interface AlertContactLink {
  owner: string;
  channel: AlertExternalChannel;
  /** Stored form — see {@link AlertContact.destination}. */
  destination: string;
  destinationHash: string;
  label: string | null;
  meta?: Record<string, unknown>;
  verified: boolean;
  verifyCodeHash?: string | null;
  verifyExpiresAt?: number | null;
  /** Stamped onto created_at. */
  linkedAt: number;
}

/** Masked, display-only view of a contact — carries no destination. Mirrors lib/alerts-shared AlertContactDto. */
export interface AlertContactView {
  channel: AlertExternalChannel;
  /**
   * Telegram: "@username", else "…" plus the chat id's last 4 digits (never the
   * full id). Discord: the webhook's own name, or null.
   */
  name: string | null;
  /** Discord: "#…" plus the last 4 digits of the webhook id. Telegram: null. */
  hint: string | null;
  verified: boolean;
  enabled: boolean;
  suspendReason: AlertContactSuspendReason | null;
  suspendedAt: number | null;
  createdAt: number;
  lastDeliveredAt: number | null;
  /** Pending Discord verification: when the code expires. Null otherwise. */
  verifyExpiresAt: number | null;
}

/** One-time Telegram deep-link code (alert_link_codes). */
export interface AlertLinkCode {
  /** 43-char base64url (32 random bytes). */
  code: string;
  owner: string;
  channel: AlertExternalChannel;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
}

/** What an outbox row sends: a rule fire, a user-requested test, or a Discord verification code. */
export type AlertOutboxKind = "fire" | "test" | "verify";

export type AlertOutboxStatus = "queued" | "sent" | "dropped";

export interface AlertOutboxItem {
  id: number;
  /** Set for `fire` rows only. */
  notificationId: number | null;
  owner: string;
  channel: AlertExternalChannel;
  kind: AlertOutboxKind;
  status: AlertOutboxStatus;
  /** Claims so far — rate-limit and pacing waits are claims too, so never a retry budget. */
  attempts: number;
  /** Transient send failures so far: the retry budget (waits do not count). */
  failures: number;
  nextAttemptAt: number;
  createdAt: number;
  /** Redacted failure summary — never a URL, token or full chat id. */
  lastError: string | null;
}

/** Insert shape for {@link AlertOutboxItem}. */
export interface NewAlertOutboxItem {
  notificationId?: number | null;
  owner: string;
  channel: AlertExternalChannel;
  kind: AlertOutboxKind;
  /** Stamped onto created_at. */
  now: number;
  /** Defaults to `now` (due immediately). */
  nextAttemptAt?: number;
}
