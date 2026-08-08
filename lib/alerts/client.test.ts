import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AlertsRequestError,
  createAlertRule,
  deleteAlertRule,
  fetchAlertInbox,
  fetchAlertRules,
  fetchAlertsUnread,
  markAlertsRead,
  patchAlertRule,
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

    expect(fetchMock).toHaveBeenCalledTimes(5);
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
