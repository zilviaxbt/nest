/**
 * Nest Alerts — wire shapes the BFF relays from the backend, for the UI stage.
 * These mirror backend/src/types/alerts.ts (camelCase JSON, unix-second
 * timestamps) plus the router's envelope objects.
 */

export type AlertTargetType = "WALLET" | "TOKEN" | "PAIR" | "GLOBAL";

export interface AlertRuleDto {
  id: number;
  /** Checksummed owner wallet. */
  owner: string;
  targetType: AlertTargetType;
  /** Lowercased watched address ('' for GLOBAL rules). */
  target: string;
  condition: string;
  params: Record<string, unknown>;
  /**
   * Display name captured from the picker at creation ("CASHCAT / WETH"), or
   * null when none was offered. Render it in place of the address; with null,
   * fall back to whatever the client knows and finally to a truncated address —
   * never invent a name.
   */
  label: string | null;
  /** Always ["INBOX"] in v1 — informational, never a UI control. */
  channels: string[];
  enabled: boolean;
  oneShot: boolean;
  cooldownSec: number;
  createdAt: number;
  updatedAt: number;
  createdBlock: number;
  lastFiredAt: number | null;
  fireCount: number;
}

export interface AlertNotificationDto {
  id: number;
  ruleId: number;
  owner: string;
  condition: string;
  firedAt: number;
  blockNumber: number;
  /**
   * Condition-specific fire detail. The inbox is served WITHOUT a rule join, so
   * the fire copies the rule's display name in as `payload.label` (absent when
   * the rule carries none) alongside `payload.token` / `payload.wallet` — read
   * the label first, the address second. A one-shot rule can also be deleted
   * out from under its history, which is exactly why the name is copied rather
   * than looked up.
   */
  payload: Record<string, unknown>;
  read: boolean;
}

/** GET /api/alerts/rules */
export interface AlertRulesResponse {
  rules: AlertRuleDto[];
  count: number;
  /** Owner law: 30 (ALERTS_MAX_RULES_PER_OWNER) — counts ALL rules, muted included. */
  cap: number;
}

/** POST /api/alerts/rules (201) and PATCH /api/alerts/rules/:id (200) */
export interface AlertRuleResponse {
  rule: AlertRuleDto;
}

/** GET /api/alerts/inbox */
export interface AlertInboxResponse {
  notifications: AlertNotificationDto[];
  /** Pass as ?cursor= for the next (older) page; null when exhausted. */
  nextCursor: number | null;
}

/** POST /api/alerts/inbox/read */
export interface AlertInboxReadResponse {
  updated: number;
}

/**
 * DELETE /api/alerts/inbox/:id — dismiss ONE fired row.
 * `ruleDeleted` is true when the row belonged to a spent one-shot rule: that
 * rule was deleted with it, freeing a slot against the 30-rule cap (refetch the
 * rules list / cap after a true). 404 when the row is not the caller's.
 */
export interface AlertNotificationDeleteResponse {
  deleted: boolean;
  ruleDeleted: boolean;
}

/**
 * POST /api/alerts/inbox/clear — clear the whole fired history for the session
 * wallet AND delete the spent one-shot rules behind it. Live rules (enabled, or
 * recurring) are untouched, so `deletedRules` is exactly the number of cap slots
 * this handed back.
 */
export interface AlertInboxClearResponse {
  deletedNotifications: number;
  deletedRules: number;
}

/** GET /api/alerts/unread */
export interface AlertUnreadResponse {
  unread: number;
}

/** The channels a wallet links for itself. */
export type AlertExternalChannel = "TELEGRAM" | "DISCORD";

/**
 * Why delivery to a contact paused. `blocked`: the Telegram user blocked the
 * bot. `revoked`: the destination is gone (Discord webhook deleted or its
 * token reset, lost channel permissions, Telegram chat not found).
 * `unreachable`: the platform kept failing. Only a re-link clears one.
 */
export type AlertContactSuspendReason = "blocked" | "revoked" | "unreachable";

/**
 * One linked delivery destination, MASKED. It never carries the destination
 * itself — no webhook URL (a bearer secret), no token, no full Telegram chat
 * id (for a DM that is the Telegram user's own id, and the wallet that minted
 * the link code need not be the person who pressed Start).
 * Display only, per owner ruling U3 (row copy "Telegram · @name · On" /
 * "Discord · webhook ‹name› · #…4821 · On"):
 *   - Telegram: `name` is "@username" when the chat has one, else "…" plus the
 *     last 4 digits of the chat id (owner-ruling default), or null when even
 *     that is unavailable; `hint` is null.
 *   - Discord: `name` is the webhook's own name as Discord reported it (null
 *     when it had none); `hint` is "#…" plus the last 4 digits of the webhook
 *     id.
 */
export interface AlertContactDto {
  channel: AlertExternalChannel;
  name: string | null;
  hint: string | null;
  /** Discord: false until the 6-digit code posted to the channel is entered back. */
  verified: boolean;
  /** The owner's On/Off. */
  enabled: boolean;
  /** Null while deliverable. */
  suspendReason: AlertContactSuspendReason | null;
  suspendedAt: number | null;
  /** When this destination was linked. */
  createdAt: number;
  /** Last successful send, accurate to about a minute; null before the first. */
  lastDeliveredAt: number | null;
  /** Pending Discord verification: unix seconds the code expires. Null otherwise. */
  verifyExpiresAt: number | null;
}

/** GET /api/alerts/contacts */
export interface AlertContactsResponse {
  contacts: AlertContactDto[];
}

/**
 * GET /api/alerts/channels — which external channels this deployment offers.
 * Config only: no wallet, no session, no destination. A channel that is not
 * `available` is ABSENT from the UI (never a disabled control). `botUsername`
 * is the public Telegram bot name for the t.me deep link, null unless
 * Telegram is available.
 */
export interface AlertChannelsResponse {
  telegram: { available: boolean; botUsername: string | null };
  discord: { available: boolean };
}

/** GET /api/alerts/health (ops surface — watermarks + lag from explorer meta). */
export interface AlertsHealthResponse {
  enabled: boolean;
  /** Unix seconds of the evaluator's last completed pass, or null before one. */
  heartbeat: number | null;
  watermarks: { swaps: number | null; transfers: number | null; native: number | null };
  lag: { swaps: number | null; transfers: number | null; native: number | null };
  sources: { dexLive: number | null; explorerLive: number | null };
  /** External delivery COUNTS only — never a destination. Null when the counts could not be read. */
  channels?: { contacts: Record<AlertExternalChannel, number>; outboxQueued: number } | null;
}
