import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { DELETE as DELETE_ROW } from "@/app/api/alerts/inbox/[id]/route";
import { POST as CLEAR } from "@/app/api/alerts/inbox/clear/route";
import { GET as INBOX } from "@/app/api/alerts/inbox/route";
import { POST as MARK_READ } from "@/app/api/alerts/inbox/read/route";
import { GET as UNREAD } from "@/app/api/alerts/unread/route";
import { SESSION_HEADER } from "@/app/api/_lib/session";
import { createChatSession, issueChatNonce, resetMemoryChatAuth } from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

vi.mock("@/lib/http/fetch-upstream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/http/fetch-upstream")>();
  return { ...actual, fetchUpstream: vi.fn() };
});
const upstream = vi.mocked(fetchUpstream);

beforeEach(() => {
  upstream.mockReset();
  resetMemoryRateLimits();
});

afterEach(() => {
  resetMemoryChatAuth();
});

async function newWallet(): Promise<{ account: PrivateKeyAccount; token: string }> {
  const account = privateKeyToAccount(generatePrivateKey());
  const nonce = await issueChatNonce(account.address);
  const signature = await account.signMessage({
    message: buildChatSessionSignMessage({ address: account.address, nonce }),
  });
  const session = await createChatSession({ address: account.address, nonce, signature });
  return { account, token: session!.token };
}

function inboxRequest(query = "", headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost/api/alerts/inbox${query}`, { headers });
}

function readRequest(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/alerts/inbox/read", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function upstreamJson(status: number, body: unknown): void {
  upstream.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function upstreamCall(): { url: URL; method?: string; body: unknown } {
  const call = upstream.mock.calls.at(-1);
  if (!call) throw new Error("the backend was never called");
  const [url, init] = call as [string, RequestInit];
  return {
    url: new URL(url),
    method: init?.method,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  };
}

describe("GET /api/alerts/inbox", () => {
  it("401s without a session and never pages anything", async () => {
    const res = await INBOX(inboxRequest("?limit=10"));
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("pages the session wallet's inbox, defaults left to the backend", async () => {
    const { account, token } = await newWallet();
    const page = {
      notifications: [{ id: 9, ruleId: 2, condition: "TOKEN_PRICE_CROSS", read: false }],
      nextCursor: 8,
    };
    upstreamJson(200, page);

    const res = await INBOX(inboxRequest("", { [SESSION_HEADER]: token }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(page);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");

    const { url } = upstreamCall();
    expect(url.pathname).toBe("/api/alerts/inbox");
    expect(url.searchParams.get("owner")).toBe(account.address);
    // Absent options are not invented — the backend owns the default page size.
    expect(url.searchParams.has("limit")).toBe(false);
    expect(url.searchParams.has("cursor")).toBe(false);
  });

  it("forwards limit and cursor as numbers", async () => {
    const { token } = await newWallet();
    upstreamJson(200, { notifications: [], nextCursor: null });

    await INBOX(inboxRequest("?limit=25&cursor=812", { [SESSION_HEADER]: token }));

    const { url } = upstreamCall();
    expect(url.searchParams.get("limit")).toBe("25");
    expect(url.searchParams.get("cursor")).toBe("812");
  });

  it("refuses paging arguments outside their range without asking the backend", async () => {
    const { token } = await newWallet();
    for (const query of ["?limit=0", "?limit=101", "?limit=abc", "?limit=10.5", "?cursor=0", "?cursor=-4"]) {
      const res = await INBOX(inboxRequest(query, { [SESSION_HEADER]: token }));
      expect(res.status, query).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("Invalid parameters");
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("accepts the range's edges", async () => {
    const { token } = await newWallet();
    for (const limit of [1, 100]) {
      upstreamJson(200, { notifications: [], nextCursor: null });
      const res = await INBOX(inboxRequest(`?limit=${limit}`, { [SESSION_HEADER]: token }));
      expect(res.status, `limit=${limit}`).toBe(200);
    }
  });
});

describe("POST /api/alerts/inbox/read", () => {
  it("401s without a session", async () => {
    const res = await MARK_READ(readRequest({ all: true }));
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("stamps the owner from the session — the body cannot name one", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { updated: 2 });

    const res = await MARK_READ(readRequest({ ids: [4, 5] }, { [SESSION_HEADER]: token }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 2 });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const call = upstreamCall();
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/api/alerts/inbox/read");
    expect(call.body).toEqual({ owner: account.address, ids: [4, 5] });
  });

  it("mark-all sends all:true and no ids", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { updated: 17 });

    await MARK_READ(readRequest({ all: true }, { [SESSION_HEADER]: token }));

    expect(upstreamCall().body).toEqual({ owner: account.address, all: true });
  });

  it("rejects an owner smuggled into the body, an empty ask, and malformed JSON", async () => {
    const { account, token } = await newWallet();

    const smuggled = await MARK_READ(
      readRequest({ all: true, owner: account.address }, { [SESSION_HEADER]: token }),
    );
    expect(smuggled.status).toBe(400);

    const empty = await MARK_READ(readRequest({}, { [SESSION_HEADER]: token }));
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe("Invalid parameters");

    const garbage = await MARK_READ(readRequest("{oops", { [SESSION_HEADER]: token }));
    expect(garbage.status).toBe(400);
    expect(await garbage.json()).toEqual({ error: "Malformed JSON body" });

    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses an oversized body with 413 rather than parsing it", async () => {
    const { token } = await newWallet();
    // Well-formed, wildly beyond the 500-id ceiling: the size guard answers first.
    const ids = Array.from({ length: 5_000 }, (_, i) => i + 1);

    const res = await MARK_READ(readRequest({ ids }, { [SESSION_HEADER]: token }));

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Request body too large" });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects an id list that is empty, oversized, or not positive integers", async () => {
    const { token } = await newWallet();
    const tooMany = Array.from({ length: 501 }, (_, i) => i + 1);
    for (const ids of [[], tooMany, [0], [-1], [2.5], ["3"]]) {
      const res = await MARK_READ(readRequest({ ids }, { [SESSION_HEADER]: token }));
      expect(res.status, JSON.stringify(ids).slice(0, 40)).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
});

/**
 * The fired history is the cap's release valve: a one-shot rule that has fired
 * is disabled and invisible but still counts against the 30 a wallet may hold,
 * so these two are the only paths by which such a rule ever leaves the table.
 * Both must be owner-scoped from the session — never from anything a client
 * could type.
 */
describe("DELETE /api/alerts/inbox/:id", () => {
  function rowContext(id: string) {
    return { params: Promise.resolve({ id }) };
  }

  function deleteRequest(id: string, headers: Record<string, string> = {}): NextRequest {
    return new NextRequest(`http://localhost/api/alerts/inbox/${id}`, {
      method: "DELETE",
      headers,
    });
  }

  it("401s without a session and deletes nothing", async () => {
    const res = await DELETE_ROW(deleteRequest("9"), rowContext("9"));
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("400s on an id that is not a positive integer, before the backend is asked", async () => {
    const { token } = await newWallet();
    for (const id of ["abc", "0", "-3", "1.5"]) {
      const res = await DELETE_ROW(
        deleteRequest(id, { [SESSION_HEADER]: token }),
        rowContext(id),
      );
      expect(res.status, id).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid notification id" });
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("scopes the delete to the session wallet and relays whether a rule went with it", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { deleted: true, ruleDeleted: true });

    const res = await DELETE_ROW(
      deleteRequest("9", { [SESSION_HEADER]: token }),
      rowContext("9"),
    );

    expect(res.status).toBe(200);
    // ruleDeleted is the UI's cue to refetch the cap counter — it must survive.
    expect(await res.json()).toEqual({ deleted: true, ruleDeleted: true });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");

    const call = upstreamCall();
    expect(call.method).toBe("DELETE");
    expect(call.url.pathname).toBe("/api/alerts/inbox/9");
    expect(call.url.searchParams.get("owner")).toBe(account.address);
  });

  it("passes the backend's 404 through — another wallet's row is simply missing", async () => {
    const { token } = await newWallet();
    upstreamJson(404, { error: "notification not found" });

    const res = await DELETE_ROW(
      deleteRequest("77", { [SESSION_HEADER]: token }),
      rowContext("77"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "notification not found" });
  });
});

describe("POST /api/alerts/inbox/clear", () => {
  function clearRequest(headers: Record<string, string> = {}, body?: unknown): NextRequest {
    return new NextRequest("http://localhost/api/alerts/inbox/clear", {
      method: "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it("401s without a session and clears nothing", async () => {
    const res = await CLEAR(clearRequest());
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("sends the SESSION wallet as owner and returns both counts", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { deletedNotifications: 12, deletedRules: 9 });

    const res = await CLEAR(clearRequest({ [SESSION_HEADER]: token }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deletedNotifications: 12, deletedRules: 9 });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");

    const call = upstreamCall();
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/api/alerts/inbox/clear");
    expect(call.body).toEqual({ owner: account.address });
  });

  it("ignores an owner a client tries to smuggle in the body", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { deletedNotifications: 0, deletedRules: 0 });

    await CLEAR(
      clearRequest(
        { [SESSION_HEADER]: token, "Content-Type": "application/json" },
        { owner: "0x00000000000000000000000000000000deadbeef" },
      ),
    );

    // The body is never read: the only owner that exists here is the proven one.
    expect(upstreamCall().body).toEqual({ owner: account.address });
  });
});

describe("GET /api/alerts/unread", () => {
  it("401s without a session — a background poll gets nothing, not a signature prompt", async () => {
    const res = await UNREAD(new NextRequest("http://localhost/api/alerts/unread"));
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("counts only the session wallet's unread, over the backend's unread-count path", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { unread: 3 });

    const res = await UNREAD(
      new NextRequest("http://localhost/api/alerts/unread", {
        headers: { [SESSION_HEADER]: token },
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unread: 3 });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const { url } = upstreamCall();
    expect(url.pathname).toBe("/api/alerts/unread-count");
    expect(url.searchParams.get("owner")).toBe(account.address);
  });

  it("an unhealthy backend is a 502, never a zero the bell would believe", async () => {
    const { token } = await newWallet();
    upstreamJson(503, { error: "starting up" });

    const res = await UNREAD(
      new NextRequest("http://localhost/api/alerts/unread", {
        headers: { [SESSION_HEADER]: token },
      }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Alerts service is unavailable" });
  });
});
