/**
 * Browser fetchers for the alerts BFF (`app/api/alerts/*`).
 *
 * Same session discipline as lib/social/client and lib/chat/dm-requests-client:
 * every call carries the wallet session token in the SESSION_HEADER and nothing
 * else — the server derives the owner from that token, so a client can never
 * name whose alerts it reads or writes. Reads are owner-scoped and expose no
 * `owner` query param at all; the `owner` field on create/patch bodies is only
 * ever COMPARED to the session wallet (403 on mismatch), never forwarded.
 *
 * Response DTOs come from lib/alerts-shared/types — the BFF relays them
 * unchanged, so this module restates nothing.
 */

import type { AlertConditionKey } from "@/lib/alerts-shared/schemas";
import type {
  AlertInboxReadResponse,
  AlertInboxResponse,
  AlertRuleResponse,
  AlertRulesResponse,
  AlertUnreadResponse,
} from "@/lib/alerts-shared/types";
import { SESSION_HEADER } from "@/lib/chat/session-header";

/**
 * A refused alerts call. Every BFF failure body carries a string `error`, so one
 * reader covers 400/401/403/404/409/429/502/504; `limit` rides only the 409 cap
 * refusal. `status` is what `isSessionRejected` (lib/social/client) reads.
 */
export class AlertsRequestError extends Error {
  readonly status: number;
  /** 30-rule cap, present on the 409 refusal. */
  readonly limit?: number;

  constructor(message: string, status: number, limit?: number) {
    super(message);
    this.name = "AlertsRequestError";
    this.status = status;
    this.limit = limit;
  }
}

async function parseJson<T>(res: Response): Promise<T> {
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const body = (data ?? {}) as { error?: string; limit?: number };
    throw new AlertsRequestError(
      body.error ?? `Alerts request failed (${res.status})`,
      res.status,
      typeof body.limit === "number" ? body.limit : undefined,
    );
  }
  return data as T;
}

function readHeaders(sessionToken: string): HeadersInit {
  return { [SESSION_HEADER]: sessionToken };
}

function writeHeaders(sessionToken: string): HeadersInit {
  return { "Content-Type": "application/json", [SESSION_HEADER]: sessionToken };
}

/* ── Rules ───────────────────────────────────────────────────────────── */

/** GET /api/alerts/rules → the session wallet's rules plus the owner-law cap. */
export async function fetchAlertRules(
  sessionToken: string,
  signal?: AbortSignal,
): Promise<AlertRulesResponse> {
  const res = await fetch("/api/alerts/rules", { headers: readHeaders(sessionToken), signal });
  return parseJson<AlertRulesResponse>(res);
}

export interface CreateAlertRuleInput {
  /** Must equal the session wallet — the server compares and then discards it. */
  owner: string;
  condition: AlertConditionKey;
  target: string;
  params: Record<string, unknown>;
  cooldownSec?: number;
  oneShot?: boolean;
  enabled?: boolean;
}

/**
 * POST /api/alerts/rules → 201 { rule }. Throws {@link AlertsRequestError} with
 * status 409 and `limit` when the wallet is at its rule cap.
 *
 * No `channels` field exists: v1 delivery is inbox-only and the shared schema is
 * strict(), so sending one would be a 400.
 */
export async function createAlertRule(
  sessionToken: string,
  input: CreateAlertRuleInput,
): Promise<AlertRuleResponse> {
  const res = await fetch("/api/alerts/rules", {
    method: "POST",
    headers: writeHeaders(sessionToken),
    body: JSON.stringify(input),
  });
  return parseJson<AlertRuleResponse>(res);
}

export interface PatchAlertRuleInput {
  owner: string;
  params?: Record<string, unknown>;
  enabled?: boolean;
  oneShot?: boolean;
  cooldownSec?: number;
}

/**
 * PATCH /api/alerts/rules/:id → 200 { rule }. A 404 means the rule is gone (or
 * was never this wallet's — the two are deliberately indistinguishable), so the
 * caller should refetch the list rather than imply an ownership problem.
 */
export async function patchAlertRule(
  sessionToken: string,
  id: number,
  patch: PatchAlertRuleInput,
): Promise<AlertRuleResponse> {
  const res = await fetch(`/api/alerts/rules/${id}`, {
    method: "PATCH",
    headers: writeHeaders(sessionToken),
    body: JSON.stringify(patch),
  });
  return parseJson<AlertRuleResponse>(res);
}

/** DELETE /api/alerts/rules/:id → 200 { deleted: true }; 404 for a gone id. */
export async function deleteAlertRule(
  sessionToken: string,
  id: number,
): Promise<{ deleted: boolean }> {
  const res = await fetch(`/api/alerts/rules/${id}`, {
    method: "DELETE",
    headers: readHeaders(sessionToken),
  });
  return parseJson<{ deleted: boolean }>(res);
}

/* ── Inbox ───────────────────────────────────────────────────────────── */

export interface FetchAlertInboxOptions {
  /** 1..100; the backend defaults to 50. */
  limit?: number;
  /**
   * The previous page's `nextCursor`; omit for page one. Cursors are notification
   * ids, so the BFF's schema takes positive integers only — a 0 (or anything
   * below it) is not a cursor and is left off the URL rather than sent to be
   * refused with a 400.
   */
  cursor?: number;
  signal?: AbortSignal;
}

/** GET /api/alerts/inbox → one newest-first page plus its next cursor. */
export async function fetchAlertInbox(
  sessionToken: string,
  options: FetchAlertInboxOptions = {},
): Promise<AlertInboxResponse> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.cursor !== undefined && options.cursor > 0) {
    query.set("cursor", String(options.cursor));
  }
  const qs = query.toString();
  const res = await fetch(`/api/alerts/inbox${qs ? `?${qs}` : ""}`, {
    headers: readHeaders(sessionToken),
    signal: options.signal,
  });
  return parseJson<AlertInboxResponse>(res);
}

/**
 * POST /api/alerts/inbox/read → { updated }. Carries no owner by design: the
 * server stamps it from the session, so foreign ids simply match nothing.
 */
export async function markAlertsRead(
  sessionToken: string,
  body: { ids: number[] } | { all: true },
): Promise<AlertInboxReadResponse> {
  const res = await fetch("/api/alerts/inbox/read", {
    method: "POST",
    headers: writeHeaders(sessionToken),
    body: JSON.stringify(body),
  });
  return parseJson<AlertInboxReadResponse>(res);
}

/** GET /api/alerts/unread → { unread } (the header bell's poll). */
export async function fetchAlertsUnread(
  sessionToken: string,
  signal?: AbortSignal,
): Promise<AlertUnreadResponse> {
  const res = await fetch("/api/alerts/unread", { headers: readHeaders(sessionToken), signal });
  return parseJson<AlertUnreadResponse>(res);
}
