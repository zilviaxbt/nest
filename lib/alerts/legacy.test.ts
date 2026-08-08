/**
 * The one-time cleanup of v1's localStorage book. Small, but it runs on every
 * page load in every browser, so the two things that matter are that it never
 * throws and that it never runs twice.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LEGACY_ALERTS_STORAGE_KEY,
  purgeLegacyAlertsStorage,
  resetLegacyAlertsPurge,
} from "./legacy";

const storage = new Map<string, string>();
const removeItem = vi.fn((key: string) => void storage.delete(key));

const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem,
};

beforeEach(() => {
  storage.clear();
  removeItem.mockClear();
  resetLegacyAlertsPurge();
  vi.stubGlobal("window", { localStorage: fakeLocalStorage });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("purgeLegacyAlertsStorage", () => {
  it("drops the retired v1 book", () => {
    storage.set(LEGACY_ALERTS_STORAGE_KEY, JSON.stringify([{ id: "a", kind: "price-cross" }]));
    purgeLegacyAlertsStorage();
    expect(storage.has(LEGACY_ALERTS_STORAGE_KEY)).toBe(false);
  });

  it("touches nothing else, and does not write when there is nothing to remove", () => {
    storage.set("nest:chat-session:0xabc", "keep me");
    purgeLegacyAlertsStorage();
    expect(removeItem).not.toHaveBeenCalled();
    expect(storage.get("nest:chat-session:0xabc")).toBe("keep me");
  });

  it("runs once per page, however many bells mount", () => {
    storage.set(LEGACY_ALERTS_STORAGE_KEY, "[]");
    purgeLegacyAlertsStorage();
    storage.set(LEGACY_ALERTS_STORAGE_KEY, "[]"); // another tab wrote it back
    purgeLegacyAlertsStorage();
    expect(removeItem).toHaveBeenCalledTimes(1);
  });

  it("a storage that refuses to answer is not a crash", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("blocked");
        },
      },
    });
    expect(() => purgeLegacyAlertsStorage()).not.toThrow();
  });

  it("does nothing at all on the server", () => {
    vi.stubGlobal("window", undefined);
    expect(() => purgeLegacyAlertsStorage()).not.toThrow();
  });
});
