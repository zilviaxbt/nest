import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AlertsRequestError,
  clearAlertInbox,
  createAlertRule,
  createAlertRuleWithSession,
  deleteAlertNotification,
  deleteAlertRule,
  fetchAlertInbox,
  fetchAlertRules,
  fetchAlertsUnread,
  markAlertsRead,
  patchAlertRule,
  readAlertsSessionToken,
} from "@/lib/alerts/client";
import { SESSION_HEADER } from "@/lib/chat/session-header";
import { isSessionRejected } from "@/lib/social/client";

const TOKEN = "a".repeat(64);
const OWNER = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const TARGET = "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984";

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

/** Whatever the BFF would have answered, without a server. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function reply(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce(jsonResponse(status, body));
}

/** The single call the module made: [url, init]. */
function lastCall(): [string, RequestInit] {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error("fetch was never called");
  return [call[0], (call[1] ?? {}) as RequestInit];
}

function headersOf(init: RequestInit): Record<string, string> {
  return (init.headers ?? {}) as Record<string, string>;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("request shaping", () => {
  it("attaches the session token to every call and never names the owner in a URL", async () => {
    reply(200, { rules: [], count: 0, cap: 30 });
    await fetchAlertRules(TOKEN);
    reply(200, { notifications: [], nextCursor: null });
    await fetchAlertInbox(TOKEN);
    reply(200, { unread: 0 });
    await fetchAlertsUnread(TOKEN);
    reply(200, { updated: 1 });
    await markAlertsRead(TOKEN, { all: true });
    reply(200, { deleted: true });
    await deleteAlertRule(TOKEN, 7);
    reply(200, { deleted: true, ruleDeleted: false });
    await deleteAlertNotification(TOKEN, 7);
    reply(200, { deletedNotifications: 0, deletedRules: 0 });
    await clearAlertInbox(TOKEN);

    expect(fetchMock).toHaveBeenCalledTimes(7);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(headersOf((init ?? {}) as RequestInit)[SESSION_HEADER]).toBe(TOKEN);
      // Identity travels in the header only — never in a query string.
      expect(url).not.toMatch(/owner=/);
      expect(url).not.toContain(TOKEN);
    }
  });

  it("GET /api/alerts/rules — bare URL, read headers, abort signal passed through", async () => {
    const controller = new AbortController();
    reply(200, { rules: [], count: 0, cap: 30 });

    await fetchAlertRules(TOKEN, controller.signal);

    const [url, init] = lastCall();
    expect(url).toBe("/api/alerts/rules");
    expect(init.method).toBeUndefined(); // default GET
    expect(headersOf(init)["Content-Type"]).toBeUndefined();
    expect(init.signal).toBe(controller.signal);
  });

  it("POST /api/alerts/rules — JSON body, exactly the fields given (no channels)", async () => {
    reply(201, { rule: { id: 1 } });

    await createAlertRule(TOKEN, {
      owner: OWNER,
      condition: "TOKEN_WHALE_TRADE",
      target: TARGET,
      params: { minUsd: 10_000, side: "buy" },
    });

    const [url, init] = lastCall();
    expect(url).toBe("/api/alerts/rules");
    expect(init.method).toBe("POST");
    expect(headersOf(init)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      owner: OWNER,
      condition: "TOKEN_WHALE_TRADE",
      target: TARGET,
      params: { minUsd: 10_000, side: "buy" },
    });
  });

  it("carries the picker's display label when one was captured", async () => {
    reply(201, { rule: { id: 2 } });

    await createAlertRule(TOKEN, {
      owner: OWNER,
      condition: "TOKEN_VOLUME",
      target: TARGET,
      params: { minUsd: 50_000 },
      label: "CASHCAT / WETH",
    });

    // Stored on the rule and copied into its fires, so the row still reads as
    // itself on another device and after this browser's cache rotates.
    expect(JSON.parse(lastCall()[1].body as string)).toMatchObject({
      label: "CASHCAT / WETH",
    });
  });

  it("PATCH and DELETE address the rule by id in the path", async () => {
    reply(200, { rule: { id: 12 } });
    await patchAlertRule(TOKEN, 12, { owner: OWNER, enabled: false });
    const [patchUrl, patchInit] = lastCall();
    expect(patchUrl).toBe("/api/alerts/rules/12");
    expect(patchInit.method).toBe("PATCH");
    expect(JSON.parse(patchInit.body as string)).toEqual({ owner: OWNER, enabled: false });

    reply(200, { deleted: true });
    await deleteAlertRule(TOKEN, 12);
    const [deleteUrl, deleteInit] = lastCall();
    expect(deleteUrl).toBe("/api/alerts/rules/12");
    expect(deleteInit.method).toBe("DELETE");
    expect(deleteInit.body).toBeUndefined();
  });

  it("mark-read carries the body shape it was given and no owner", async () => {
    reply(200, { updated: 2 });
    await markAlertsRead(TOKEN, { ids: [4, 5] });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ ids: [4, 5] });
    expect(lastCall()[0]).toBe("/api/alerts/inbox/read");

    reply(200, { updated: 9 });
    await markAlertsRead(TOKEN, { all: true });
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ all: true });
  });

  it("a fired row is DELETED, not hidden — and says whether its rule went too", async () => {
    reply(200, { deleted: true, ruleDeleted: true });

    const result = await deleteAlertNotification(TOKEN, 91);

    const [url, init] = lastCall();
    expect(url).toBe("/api/alerts/inbox/91");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
    // true means a spent one-shot just handed a cap slot back: refetch rules.
    expect(result).toEqual({ deleted: true, ruleDeleted: true });
  });

  it("clearing the history is a bodyless POST — the owner is the session's", async () => {
    reply(200, { deletedNotifications: 4, deletedRules: 3 });

    const result = await clearAlertInbox(TOKEN);

    const [url, init] = lastCall();
    expect(url).toBe("/api/alerts/inbox/clear");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(result).toEqual({ deletedNotifications: 4, deletedRules: 3 });
  });

  it("GET /api/alerts/unread is the bell's path", async () => {
    reply(200, { unread: 3 });
    expect(await fetchAlertsUnread(TOKEN)).toEqual({ unread: 3 });
    expect(lastCall()[0]).toBe("/api/alerts/unread");
  });
});

describe("inbox paging", () => {
  it("omits the query string entirely on page one", async () => {
    reply(200, { notifications: [], nextCursor: null });
    await fetchAlertInbox(TOKEN);
    expect(lastCall()[0]).toBe("/api/alerts/inbox");
  });

  it("sends limit and cursor when given", async () => {
    reply(200, { notifications: [], nextCursor: null });
    await fetchAlertInbox(TOKEN, { limit: 25 });
    expect(lastCall()[0]).toBe("/api/alerts/inbox?limit=25");

    reply(200, { notifications: [], nextCursor: null });
    await fetchAlertInbox(TOKEN, { limit: 25, cursor: 812 });
    expect(lastCall()[0]).toBe("/api/alerts/inbox?limit=25&cursor=812");
  });

  it("omits a non-positive cursor, which the BFF schema would refuse with a 400", async () => {
    // Cursors are notification ids: the inbox route parses them as
    // z.number().int().positive(), so 0 is not "page one", it is a refusal.
    reply(200, { notifications: [], nextCursor: null });
    await fetchAlertInbox(TOKEN, { cursor: 0 });
    expect(lastCall()[0]).toBe("/api/alerts/inbox");

    reply(200, { notifications: [], nextCursor: null });
    await fetchAlertInbox(TOKEN, { limit: 25, cursor: -3 });
    expect(lastCall()[0]).toBe("/api/alerts/inbox?limit=25");
  });

  it("returns the page and its next cursor unchanged", async () => {
    const page = {
      notifications: [{ id: 9, ruleId: 1, condition: "WALLET_ANY_TX", read: false }],
      nextCursor: 8,
    };
    reply(200, page);
    expect(await fetchAlertInbox(TOKEN, { limit: 1 })).toEqual(page);
  });
});

describe("error mapping", () => {
  it("409 cap refusal keeps the server's sentence and exposes the numeric limit", async () => {
    reply(409, {
      error: "rule limit reached (30 per wallet — delete one to free a slot)",
      limit: 30,
    });

    const err = await createAlertRule(TOKEN, {
      owner: OWNER,
      condition: "WALLET_ANY_TX",
      target: TARGET,
      params: {},
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AlertsRequestError);
    const refusal = err as AlertsRequestError;
    expect(refusal.status).toBe(409);
    expect(refusal.limit).toBe(30);
    // Rendered verbatim in the create flow — no rewording here.
    expect(refusal.message).toBe("rule limit reached (30 per wallet — delete one to free a slot)");
  });

  it("carries no limit on refusals that are not the cap", async () => {
    reply(404, { error: "rule not found" });
    const err = (await patchAlertRule(TOKEN, 3, { owner: OWNER, enabled: true }).catch(
      (e: unknown) => e,
    )) as AlertsRequestError;
    expect(err.status).toBe(404);
    expect(err.limit).toBeUndefined();
    expect(err.message).toBe("rule not found");
  });

  it("a 409 without a numeric limit still refuses, just without the number", async () => {
    reply(409, { error: "rule limit reached" });
    const err = (await createAlertRule(TOKEN, {
      owner: OWNER,
      condition: "WALLET_ANY_TX",
      target: TARGET,
      params: {},
    }).catch((e: unknown) => e)) as AlertsRequestError;
    expect(err.status).toBe(409);
    expect(err.limit).toBeUndefined();
  });

  it("401 is readable by isSessionRejected, so the page can re-authorize", async () => {
    reply(401, { error: "Wallet session required.", correlationId: "abc" });
    const err = await fetchAlertRules(TOKEN).catch((e: unknown) => e);
    expect(isSessionRejected(err)).toBe(true);
    expect((err as AlertsRequestError).message).toBe("Wallet session required.");
  });

  it("every other refusal shape surfaces its error string", async () => {
    for (const [status, body] of [
      [400, { error: "Invalid parameters", details: { fieldErrors: {} } }],
      [400, { error: "params.minUsd: Number must be greater than 0" }],
      [403, { error: "Session wallet does not match the alert owner" }],
      [429, { error: "Too many requests", correlationId: "x" }],
      [502, { error: "Alerts service is unavailable" }],
      [504, { error: "Alerts service did not respond in time" }],
    ] as [number, { error: string }][]) {
      reply(status, body);
      const err = (await fetchAlertRules(TOKEN).catch((e: unknown) => e)) as AlertsRequestError;
      expect(err).toBeInstanceOf(AlertsRequestError);
      expect(err.status).toBe(status);
      expect(err.message).toBe(body.error);
    }
  });

  it("falls back to a status line when the failure body is not JSON at all", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 502 }));
    const err = (await fetchAlertsUnread(TOKEN).catch((e: unknown) => e)) as AlertsRequestError;
    expect(err.message).toBe("Alerts request failed (502)");
    expect(err.status).toBe(502);
    expect(err.name).toBe("AlertsRequestError");
  });

  it("a network failure propagates untouched — it is not a refusal", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const err = await fetchAlertRules(TOKEN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err).not.toBeInstanceOf(AlertsRequestError);
  });
});

/* ── Session at the moment of value ──────────────────────────────────── */

const SESSION_STORAGE_KEY = `nest:chat-session:${OWNER.toLowerCase()}`;

/** Minimal window + localStorage for the node test environment. */
function stubBrowserStorage(): Map<string, string> {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  vi.stubGlobal("window", { localStorage });
  vi.stubGlobal("localStorage", localStorage);
  return store;
}

/** A live session for OWNER, an hour out so the 60s expiry buffer clears it. */
function seedSession(store: Map<string, string>, token = TOKEN): void {
  store.set(
    SESSION_STORAGE_KEY,
    JSON.stringify({ token, address: OWNER, expiresAt: Date.now() + 3_600_000 }),
  );
}

const PCT_MOVE_FIELDS = {
  condition: "TOKEN_PCT_MOVE",
  target: TARGET,
  params: { percent: 25 },
  oneShot: true,
} as const;

function ruleResponse(): { rule: Record<string, unknown> } {
  return {
    rule: {
      id: 11,
      owner: OWNER,
      targetType: "TOKEN",
      target: TARGET,
      condition: "TOKEN_PCT_MOVE",
      params: { percent: 25 },
      channels: ["INBOX"],
      enabled: true,
      oneShot: true,
      cooldownSec: 60,
      createdAt: 1,
      updatedAt: 1,
      createdBlock: 1,
      lastFiredAt: null,
      fireCount: 0,
    },
  };
}

describe("createAlertRuleWithSession", () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = stubBrowserStorage();
  });

  it("reuses a stored session: one POST, no signature prompt", async () => {
    seedSession(store);
    const signMessage = vi.fn<(m: string) => Promise<string | null>>();
    reply(201, ruleResponse());

    const result = await createAlertRuleWithSession(OWNER, signMessage, PCT_MOVE_FIELDS);

    expect(signMessage).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.sessionToken).toBe(TOKEN);
    expect(result.rule.id).toBe(11);

    const [url, init] = lastCall();
    expect(url).toBe("/api/alerts/rules");
    expect(init.method).toBe("POST");
    expect(headersOf(init)[SESSION_HEADER]).toBe(TOKEN);
    // owner comes from the connected wallet — the UI never types an address.
    expect(JSON.parse(String(init.body))).toEqual({ ...PCT_MOVE_FIELDS, owner: OWNER });
  });

  it("mints a session at the click, then creates — nonce, sign, session, create", async () => {
    const signMessage = vi.fn(async () => "0xsignature");
    reply(200, { nonce: "n-1" });
    reply(200, { sessionToken: TOKEN, expiresAt: Date.now() + 3_600_000 });
    reply(201, ruleResponse());

    await createAlertRuleWithSession(OWNER, signMessage, PCT_MOVE_FIELDS);

    expect(signMessage).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "/api/chat/nonce",
      "/api/chat/session",
      "/api/alerts/rules",
    ]);
    // The minted token is kept, so the next create asks for no signature.
    expect(readAlertsSessionToken(OWNER)).toBe(TOKEN);
  });

  it("a declined signature never reaches the create endpoint", async () => {
    const signMessage = vi.fn(async () => null);
    reply(200, { nonce: "n-1" });

    const err = await createAlertRuleWithSession(OWNER, signMessage, PCT_MOVE_FIELDS).catch(
      (e: unknown) => e,
    );

    expect((err as Error).message).toBe("Wallet signature required");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["/api/chat/nonce"]);
  });

  it("surfaces the 30-rule cap refusal with its limit", async () => {
    seedSession(store);
    reply(409, { error: "rule limit reached (30 per wallet)", limit: 30 });

    const err = (await createAlertRuleWithSession(OWNER, vi.fn(), PCT_MOVE_FIELDS).catch(
      (e: unknown) => e,
    )) as AlertsRequestError;

    expect(err).toBeInstanceOf(AlertsRequestError);
    expect(err.status).toBe(409);
    expect(err.limit).toBe(30);
  });

  it("a rejected token is dropped, not silently re-signed", async () => {
    seedSession(store);
    const signMessage = vi.fn(async () => "0xsignature");
    reply(401, { error: "Wallet session required." });

    const err = (await createAlertRuleWithSession(OWNER, signMessage, PCT_MOVE_FIELDS).catch(
      (e: unknown) => e,
    )) as AlertsRequestError;

    expect(err.status).toBe(401);
    expect(err.message).toBe("Wallet authorization expired. Try that again.");
    expect(isSessionRejected(err)).toBe(true);
    // No second prompt in the same click; the stale token is gone so the
    // NEXT click mints cleanly.
    expect(signMessage).not.toHaveBeenCalled();
    expect(readAlertsSessionToken(OWNER)).toBeNull();
  });

  it("refuses to act without a connected wallet, before any fetch", async () => {
    const err = await createAlertRuleWithSession("", vi.fn(), PCT_MOVE_FIELDS).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe("Connect your wallet first");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("readAlertsSessionToken", () => {
  it("is a pure read — no wallet, no session, no network, ever", async () => {
    const store = stubBrowserStorage();
    expect(readAlertsSessionToken(null)).toBeNull();
    expect(readAlertsSessionToken(undefined)).toBeNull();
    expect(readAlertsSessionToken(OWNER)).toBeNull();

    seedSession(store);
    expect(readAlertsSessionToken(OWNER)).toBe(TOKEN);
    // Case is not identity: the picker and wagmi disagree on it constantly.
    expect(readAlertsSessionToken(OWNER.toLowerCase())).toBe(TOKEN);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats a session inside its expiry buffer as absent", () => {
    const store = stubBrowserStorage();
    store.set(
      SESSION_STORAGE_KEY,
      JSON.stringify({ token: TOKEN, address: OWNER, expiresAt: Date.now() + 30_000 }),
    );
    expect(readAlertsSessionToken(OWNER)).toBeNull();
  });
});
