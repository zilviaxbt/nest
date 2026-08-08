/**
 * Live delivery, the half that speaks. v1 toasted the instant an alert fired;
 * the server engine gives an open tab one clue — the unread count rising — and
 * this module turns that into the same toast. What is worth pinning is the
 * copy, the fallback name (the bell has no pools cache), and the two ways this
 * could become noise: repeating a fire, or shouting a whole page of history.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toast } from "@/components/ui/Toaster";
import type { AlertNotificationDto } from "@/lib/alerts-shared/types";

vi.mock("@/components/ui/Toaster", () => ({ toast: vi.fn() }));

type FiredToastsModule = typeof import("@/components/alerts/fired-toasts");

const WALLET = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x020bfc65b39a3d0b1e1a1b1c1d1e1f2021222324";
const SESSION = "s".repeat(64);

const storage = new Map<string, string>();
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const toastMock = vi.mocked(toast);

const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};

function storeSession(): void {
  storage.set(
    `nest:chat-session:${WALLET.toLowerCase()}`,
    JSON.stringify({ token: SESSION, address: WALLET, expiresAt: Date.now() + 3_600_000 }),
  );
}

function notification(overrides: Partial<AlertNotificationDto> = {}): AlertNotificationDto {
  return {
    id: 9,
    ruleId: 1,
    owner: WALLET,
    condition: "TOKEN_VOLUME",
    firedAt: 1_700_000_500,
    blockNumber: 200,
    payload: { token: TOKEN, label: "CASHCAT / WETH", value: 1_240_000, threshold: 50_000 },
    read: false,
    ...overrides,
  };
}

function inboxReplies(...pages: AlertNotificationDto[][]): void {
  for (const page of pages) {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ notifications: page, nextCursor: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }
}

let mod: FiredToastsModule;

beforeEach(async () => {
  storage.clear();
  fetchMock.mockReset();
  toastMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", { localStorage: fakeLocalStorage });
  vi.stubGlobal("localStorage", fakeLocalStorage);
  vi.resetModules();
  mod = await import("@/components/alerts/fired-toasts");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("firedAlertToast", () => {
  it("speaks v1's shape: mono label, pair — condition, observed value", async () => {
    const { toFiredView } = await import("@/lib/alerts/display");
    expect(mod.firedAlertToast(toFiredView(notification()))).toEqual({
      kind: "info",
      label: "Alert fired",
      message: "CASHCAT / WETH — 24h volume ≥ $50.0K",
      value: "at $1.24M",
    });
  });

  it("falls back to a shortened address — the bell holds no pools cache", async () => {
    const { toFiredView } = await import("@/lib/alerts/display");
    const view = toFiredView(notification({ payload: { token: TOKEN, value: 1, threshold: 1 } }));
    expect(mod.firedAlertToast(view).message).toMatch(/^0x020bfc…222324 — /);
  });

  it("omits the value line rather than printing a zero it did not observe", async () => {
    const { toFiredView } = await import("@/lib/alerts/display");
    const view = toFiredView(notification({ payload: { token: TOKEN, label: "A / B" } }));
    expect(mod.firedAlertToast(view).value).toBeUndefined();
  });
});

describe("announceFiredAlerts", () => {
  it("reads exactly the rows the rise accounts for, oldest toasted first", async () => {
    storeSession();
    inboxReplies([notification({ id: 12 }), notification({ id: 11 })]);

    await mod.announceFiredAlerts({ address: WALLET, previous: 0, next: 2 });

    expect(fetchMock.mock.calls[0][0]).toBe("/api/alerts/inbox?limit=2");
    // Newest last, the way the Toaster stacks toward the corner.
    expect(toastMock).toHaveBeenCalledTimes(2);
    expect(toastMock.mock.calls.map((c) => c[0].message)).toEqual([
      "CASHCAT / WETH — 24h volume ≥ $50.0K",
      "CASHCAT / WETH — 24h volume ≥ $50.0K",
    ]);
  });

  it("never says the same fire twice, however the polls overlap", async () => {
    storeSession();
    inboxReplies([notification({ id: 12 })], [notification({ id: 13 }), notification({ id: 12 })]);

    await mod.announceFiredAlerts({ address: WALLET, previous: 0, next: 1 });
    await mod.announceFiredAlerts({ address: WALLET, previous: 1, next: 2 });

    expect(toastMock).toHaveBeenCalledTimes(2);
  });

  it("never shouts more than the Toaster can stack", async () => {
    storeSession();
    inboxReplies([9, 8, 7].map((id) => notification({ id })));

    await mod.announceFiredAlerts({ address: WALLET, previous: 0, next: 40 });

    expect(fetchMock.mock.calls[0][0]).toBe(
      `/api/alerts/inbox?limit=${mod.MAX_FIRED_TOASTS}`,
    );
    expect(toastMock).toHaveBeenCalledTimes(mod.MAX_FIRED_TOASTS);
  });

  it("stays silent without a stored session — a toast may not pop a signature", async () => {
    await mod.announceFiredAlerts({ address: WALLET, previous: 0, next: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("a failed read is silence, not a crash — the bell's count still tells the story", async () => {
    storeSession();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(
      mod.announceFiredAlerts({ address: WALLET, previous: 0, next: 1 }),
    ).resolves.toBeUndefined();
    expect(toastMock).not.toHaveBeenCalled();
  });
});
