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
