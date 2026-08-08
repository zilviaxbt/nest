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
  AlertInboxClearResponse,
  AlertInboxReadResponse,
  AlertInboxResponse,
  AlertNotificationDeleteResponse,
  AlertRuleResponse,
  AlertRulesResponse,
  AlertUnreadResponse,
} from "@/lib/alerts-shared/types";
import { clearChatSession, readChatSession } from "@/lib/chat/session-client";
import { SESSION_HEADER } from "@/lib/chat/session-header";
import { ensureWalletSession, isSessionRejected } from "@/lib/social/client";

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
  /**
   * The display name the picker showed ("CASHCAT / WETH"), stored on the rule
   * and copied into every fire — so a row reads as itself on another device and
   * after this browser's pools cache rotates. Scrubbed and capped server-side;
   * omitting it simply means the row falls back to an address.
   */
  label?: string;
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

/**
 * DELETE /api/alerts/inbox/:id → { deleted, ruleDeleted }.
 *
 * A real delete, not a local hide: when the row belongs to a spent one-shot the
 * server deletes that RULE with it and answers `ruleDeleted: true`, which frees
 * a slot under the 30-rule cap — refetch {@link fetchAlertRules} after one.
 * A 404 means the row is already gone (or never this wallet's).
 */
export async function deleteAlertNotification(
  sessionToken: string,
  id: number,
): Promise<AlertNotificationDeleteResponse> {
  const res = await fetch(`/api/alerts/inbox/${id}`, {
    method: "DELETE",
    headers: readHeaders(sessionToken),
  });
  return parseJson<AlertNotificationDeleteResponse>(res);
}

/**
 * POST /api/alerts/inbox/clear → { deletedNotifications, deletedRules }.
 *
 * Clears the wallet's whole fired history and the spent one-shot rules behind
 * it. Bodyless by design — the owner is the session's, never the client's — so
 * it can only ever clear the caller's own history.
 */
export async function clearAlertInbox(sessionToken: string): Promise<AlertInboxClearResponse> {
  const res = await fetch("/api/alerts/inbox/clear", {
    method: "POST",
    headers: readHeaders(sessionToken),
  });
  return parseJson<AlertInboxClearResponse>(res);
}

/** GET /api/alerts/unread → { unread } (the header bell's poll). */
export async function fetchAlertsUnread(
  sessionToken: string,
  signal?: AbortSignal,
): Promise<AlertUnreadResponse> {
  const res = await fetch("/api/alerts/unread", { headers: readHeaders(sessionToken), signal });
  return parseJson<AlertUnreadResponse>(res);
}

/* ── Session at the moment of value ──────────────────────────────────── */

/** Wallet signer, matching wagmi's `signMessageAsync` shape (null = declined). */
export type SignMessage = (message: string) => Promise<string | null>;

/**
 * The session token this browser ALREADY holds for `address` — no network, no
 * signature, no prompt. Null when there is none (or it is within a minute of
 * expiry, which `readChatSession` treats as none).
 *
 * This is the read the Alerts Center opens with: a returning wallet loads its
 * server rules silently, and a visitor without one simply gets an empty page
 * instead of a wall. Never call it to DECIDE whether to render the picker —
 * the picker and form are unconditional.
 */
export function readAlertsSessionToken(address: string | null | undefined): string | null {
  if (!address) return null;
  return readChatSession(address)?.token ?? null;
}

/**
 * Run one alerts call with a session, minting one at the moment of value.
 *
 * `ensureWalletSession` reuses the stored token and only asks the wallet to
 * sign when there is none — so the signature prompt appears on the click that
 * needs it, never on page load. A token the server rejects mid-flight is
 * dropped rather than silently re-minted (the lib/social `withSession` idiom):
 * a second signature the user did not ask for is worse than one honest retry.
 */
export async function withAlertsSession<T>(
  address: string,
  signMessage: SignMessage,
  action: (sessionToken: string) => Promise<T>,
): Promise<T> {
  if (!address) throw new Error("Connect your wallet first");
  const sessionToken = await ensureWalletSession(address, signMessage);
  try {
    return await action(sessionToken);
  } catch (err) {
    if (isSessionRejected(err)) {
      clearChatSession(address);
      throw new AlertsRequestError("Wallet authorization expired. Try that again.", 401);
    }
    throw err;
  }
}

/** Everything a rule needs except its owner, which comes from the session. */
export type CreateAlertRuleFields = Omit<CreateAlertRuleInput, "owner">;

/**
 * THE create path: connect-if-needed, authorize-if-needed, create — one call.
 *
 * `owner` is taken from the connected wallet and never typed; `target` is the
 * token address the pair picker already supplies (a pools-cache `pool_name`,
 * lowercase), which the shared schema accepts as-is. Resolves with the created
 * rule and the session token that made it, so a caller can go straight on to
 * `fetchAlertRules` without re-deriving one.
 *
 * Throws {@link AlertsRequestError} for anything the BFF refused — notably
 * `status === 409` with `limit` set when the wallet is at its rule cap — and a
 * plain Error when the wallet declined to sign.
 */
export async function createAlertRuleWithSession(
  address: string,
  signMessage: SignMessage,
  fields: CreateAlertRuleFields,
): Promise<AlertRuleResponse & { sessionToken: string }> {
  return withAlertsSession(address, signMessage, async (sessionToken) => {
    const created = await createAlertRule(sessionToken, { ...fields, owner: address });
    return { ...created, sessionToken };
  });
}
