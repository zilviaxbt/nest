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

/** GET /api/alerts/health (ops surface — watermarks + lag from explorer meta). */
export interface AlertsHealthResponse {
  enabled: boolean;
  /** Unix seconds of the evaluator's last completed pass, or null before one. */
  heartbeat: number | null;
  watermarks: { swaps: number | null; transfers: number | null; native: number | null };
  lag: { swaps: number | null; transfers: number | null; native: number | null };
  sources: { dexLive: number | null; explorerLive: number | null };
}
