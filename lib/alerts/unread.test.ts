/**
 * The bell singleton's contract, pinned without a DOM.
 *
 * lib/alerts/unread is one module-level poller shared by every mount, so its
 * sharp edges are all cross-call: a reply arriving after the user switched
 * wallets, a de-dupe that hands wallet B wallet A's request, a refresh issued
 * after a mark-read that answers with the count from before it, and a timer
 * left running for a visitor who never connected anything. None of that needs
 * React — the store, the poll and the lifecycle are plain exported functions,
 * and these tests drive them directly.
 *
 * The module is re-imported per test (vi.resetModules) because the singleton IS
 * the state under test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_HEADER } from "@/lib/chat/session-header";

type UnreadModule = typeof import("@/lib/alerts/unread");

const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

const storage = new Map<string, string>();
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
};

/** What `writeChatSession` would have left behind for an authorized wallet. */
function storeSession(address: string, token: string): void {
  storage.set(
    `nest:chat-session:${address.toLowerCase()}`,
    JSON.stringify({ token, address, expiresAt: Date.now() + 3_600_000 }),
  );
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** A poll that has left but not answered — the shape every race here needs. */
function deferredPoll(): { answer: (unread: unknown) => void } {
  let settle!: (body: unknown) => void;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        settle = (body) => resolve(jsonResponse(body));
      }),
  );
  return { answer: (unread: unknown) => settle({ unread }) };
}

/** The session token the nth fetch carried. */
function tokenOfCall(index: number): string | undefined {
  const init = fetchMock.mock.calls[index]?.[1];
  return ((init?.headers ?? {}) as Record<string, string>)[SESSION_HEADER];
}

/**
 * Let every queued promise reaction (then → catch → finally) run. A macrotask
 * hop drains the whole microtask queue however deep the chain — a fixed count
 * of microtask rounds proved too shallow for undici's Response.json() and let
 * expect-zero assertions pass before the reply had even been processed.
 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let mod: UnreadModule;

beforeEach(async () => {
  storage.clear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", { localStorage: fakeLocalStorage });
  vi.stubGlobal("localStorage", fakeLocalStorage);
  vi.resetModules();
  mod = await import("@/lib/alerts/unread");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("wallet scoping", () => {
  it("issues wallet B its own request instead of handing it A's in-flight one", async () => {
    storeSession(WALLET_A, TOKEN_A);
    storeSession(WALLET_B, TOKEN_B);
    const pollA = deferredPoll();
    const pollB = deferredPoll();

    mod.setAlertsUnreadAddress(WALLET_A);
    void mod.loadAlertsUnread();
    mod.setAlertsUnreadAddress(WALLET_B);
    void mod.loadAlertsUnread();

    // The de-dupe is keyed by address: B is a request of its own, not a
    // subscription to A's promise (which would leave B unpolled for a whole
    // interval while A's count landed in B's bell).
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(tokenOfCall(0)).toBe(TOKEN_A);
    expect(tokenOfCall(1)).toBe(TOKEN_B);

    pollA.answer(7);
    await flush();
    expect(mod.getAlertsUnreadSnapshot()).toBe(0);

    pollB.answer(2);
    await flush();
    expect(mod.getAlertsUnreadSnapshot()).toBe(2);
  });

  it("drops a reply for a wallet that is no longer the polled one", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const pollA = deferredPoll();

    mod.setAlertsUnreadAddress(WALLET_A);
    void mod.loadAlertsUnread();
    mod.setAlertsUnreadAddress(WALLET_B); // switched mid-flight, no session for B
    pollA.answer(9);
    await flush();

    expect(mod.getAlertsUnreadSnapshot()).toBe(0);
  });

  it("clears the count and tells the bell the moment the wallet changes", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const seen: number[] = [];
    const unsubscribe = mod.subscribeAlertsUnread(() => seen.push(mod.getAlertsUnreadSnapshot()));
    try {
      mod.setAlertsUnreadAddress(WALLET_A);
      fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 4 }));
      await mod.loadAlertsUnread();
      expect(seen).toEqual([4]);

      mod.setAlertsUnreadAddress(WALLET_B);
      expect(seen).toEqual([4, 0]);
    } finally {
      mod.setAlertsUnreadAddress(null);
      unsubscribe();
    }
  });

  it("a second load for the same wallet joins the one in flight", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const poll = deferredPoll();
    mod.setAlertsUnreadAddress(WALLET_A);

    const first = mod.loadAlertsUnread();
    const second = mod.loadAlertsUnread();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    poll.answer(3);
    await Promise.all([first, second]);
    expect(mod.getAlertsUnreadSnapshot()).toBe(3);

    // The entry retires when it settles, so the next tick really polls again.
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 5 }));
    await mod.loadAlertsUnread();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mod.getAlertsUnreadSnapshot()).toBe(5);
  });

  it("polls nothing at all without a stored session, and reads zero", async () => {
    mod.setAlertsUnreadAddress(WALLET_A); // connected, never authorized
    await mod.loadAlertsUnread();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mod.getAlertsUnreadSnapshot()).toBe(0);
  });
});

describe("forced refresh after a mark-read", () => {
  it("issues a new request rather than returning the poll that predates the write", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const stalePoll = deferredPoll();
    const forcedPoll = deferredPoll();
    mod.setAlertsUnreadAddress(WALLET_A);

    void mod.loadAlertsUnread(); // left before the mark-read; would answer 5
    mod.refreshAlertsUnread(); // the Alerts Center, right after marking all read

    expect(fetchMock).toHaveBeenCalledTimes(2);

    forcedPoll.answer(0);
    await flush();
    expect(mod.getAlertsUnreadSnapshot()).toBe(0);

    // The superseded poll's pre-mark-read count must not reinstate the badge.
    stalePoll.answer(5);
    await flush();
    expect(mod.getAlertsUnreadSnapshot()).toBe(0);
  });

  it("force still refuses to invent a wallet or a session", async () => {
    mod.setAlertsUnreadAddress(null);
    await mod.loadAlertsUnread({ force: true });
    mod.setAlertsUnreadAddress(WALLET_A);
    await mod.loadAlertsUnread({ force: true });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the count itself", () => {
  it("keeps the last known count when a poll fails — a blip is not zero alerts", async () => {
    storeSession(WALLET_A, TOKEN_A);
    mod.setAlertsUnreadAddress(WALLET_A);

    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 4 }));
    await mod.loadAlertsUnread();
    expect(mod.getAlertsUnreadSnapshot()).toBe(4);

    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await mod.loadAlertsUnread();
    expect(mod.getAlertsUnreadSnapshot()).toBe(4);

    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 502 }));
    await mod.loadAlertsUnread();
    expect(mod.getAlertsUnreadSnapshot()).toBe(4);
  });

  it("normalizes whatever the wire says into a whole, non-negative count", async () => {
    storeSession(WALLET_A, TOKEN_A);
    mod.setAlertsUnreadAddress(WALLET_A);

    for (const [wire, shown] of [
      [2.7, 2],
      [-3, 0],
      ["12", 0],
      [Number.NaN, 0],
    ] as [unknown, number][]) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ unread: wire }));
      await mod.loadAlertsUnread();
      expect(mod.getAlertsUnreadSnapshot()).toBe(shown);
      // Back to a known number so the next case cannot pass by inertia.
      fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 99 }));
      await mod.loadAlertsUnread();
      expect(mod.getAlertsUnreadSnapshot()).toBe(99);
    }
  });
});

/**
 * Live delivery. The count rising between two polls is the ONLY thing an open
 * tab learns about a fire, so it is what the toast rides — which makes the
 * baseline rule load-bearing: without it every page load would announce history
 * as breaking news.
 */
describe("fired events", () => {
  it("says nothing about the first count it ever reads for a wallet", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const events: unknown[] = [];
    const off = mod.subscribeAlertsFired((e) => events.push(e));

    mod.setAlertsUnreadAddress(WALLET_A);
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 3 }));
    await mod.loadAlertsUnread();

    expect(mod.getAlertsUnreadSnapshot()).toBe(3);
    expect(events).toEqual([]);
    off();
  });

  it("announces a rise once, with the wallet and both counts", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const events: { address: string; previous: number; next: number }[] = [];
    const off = mod.subscribeAlertsFired((e) => events.push(e));

    mod.setAlertsUnreadAddress(WALLET_A);
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 1 })); // baseline
    await mod.loadAlertsUnread();
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 3 })); // two fired
    await mod.loadAlertsUnread();

    expect(events).toEqual([{ address: WALLET_A, previous: 1, next: 3 }]);

    // Steady and falling counts are not events: reading the inbox drops the
    // count to zero and that is not a fire.
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 3 }));
    await mod.loadAlertsUnread();
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 0 }));
    await mod.loadAlertsUnread();
    expect(events).toHaveLength(1);

    // …and the next fire after a mark-read is announced again.
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 1 }));
    await mod.loadAlertsUnread();
    expect(events).toHaveLength(2);
    off();
  });

  it("re-baselines on a wallet switch, so B's history is not A's news", async () => {
    storeSession(WALLET_A, TOKEN_A);
    storeSession(WALLET_B, TOKEN_B);
    const events: unknown[] = [];
    const off = mod.subscribeAlertsFired((e) => events.push(e));

    mod.setAlertsUnreadAddress(WALLET_A);
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 0 }));
    await mod.loadAlertsUnread();

    mod.setAlertsUnreadAddress(WALLET_B);
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 8 }));
    await mod.loadAlertsUnread();

    expect(mod.getAlertsUnreadSnapshot()).toBe(8);
    expect(events).toEqual([]);
    off();
  });

  it("re-baselines when the wallet loses its session — authorizing is not a fire", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const events: unknown[] = [];
    const off = mod.subscribeAlertsFired((e) => events.push(e));

    mod.setAlertsUnreadAddress(WALLET_A);
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 0 }));
    await mod.loadAlertsUnread();

    storage.clear(); // session expired / server restarted
    await mod.loadAlertsUnread();

    storeSession(WALLET_A, TOKEN_A); // signed again
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 5 }));
    await mod.loadAlertsUnread();

    expect(events).toEqual([]);
    off();
  });

  it("unsubscribing really stops the announcements", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const events: unknown[] = [];
    const off = mod.subscribeAlertsFired((e) => events.push(e));

    mod.setAlertsUnreadAddress(WALLET_A);
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 0 }));
    await mod.loadAlertsUnread();
    off();

    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 4 }));
    await mod.loadAlertsUnread();
    expect(events).toEqual([]);
  });
});

describe("timer lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds no timer for a visitor with no wallet connected", () => {
    const unsubscribe = mod.subscribeAlertsUnread(() => {});
    expect(vi.getTimerCount()).toBe(0);

    mod.setAlertsUnreadAddress(null);
    expect(vi.getTimerCount()).toBe(0);

    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts the interval when a wallet appears and drops it when it goes away", () => {
    const unsubscribe = mod.subscribeAlertsUnread(() => {});

    mod.setAlertsUnreadAddress(WALLET_A);
    expect(vi.getTimerCount()).toBe(1);

    mod.setAlertsUnreadAddress(null); // disconnected
    expect(vi.getTimerCount()).toBe(0);

    mod.setAlertsUnreadAddress(WALLET_A);
    expect(vi.getTimerCount()).toBe(1);

    unsubscribe(); // last bell unmounted
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ticks silently while unauthorized, then catches a session minted elsewhere", async () => {
    const unsubscribe = mod.subscribeAlertsUnread(() => {});
    mod.setAlertsUnreadAddress(WALLET_A);

    await vi.advanceTimersByTimeAsync(mod.ALERTS_UNREAD_POLL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled(); // a tick without a session is a localStorage read

    storeSession(WALLET_A, TOKEN_A); // the other tab just authorized
    fetchMock.mockResolvedValueOnce(jsonResponse({ unread: 6 }));
    await vi.advanceTimersByTimeAsync(mod.ALERTS_UNREAD_POLL_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tokenOfCall(0)).toBe(TOKEN_A);
    expect(mod.getAlertsUnreadSnapshot()).toBe(6);

    unsubscribe();
  });

  it("stops polling once the last subscriber is gone", async () => {
    storeSession(WALLET_A, TOKEN_A);
    const unsubscribe = mod.subscribeAlertsUnread(() => {});
    mod.setAlertsUnreadAddress(WALLET_A);

    fetchMock.mockResolvedValue(jsonResponse({ unread: 1 }));
    await vi.advanceTimersByTimeAsync(mod.ALERTS_UNREAD_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    unsubscribe();
    await vi.advanceTimersByTimeAsync(mod.ALERTS_UNREAD_POLL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
