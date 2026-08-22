import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TIME_MODE_STORAGE_KEY,
  _resetTimeDisplayForTests,
  ageTickSubscriberCount,
  formatAbsoluteTime,
  getTimeDisplayMode,
  setTimeDisplayMode,
  subscribeAgeTick,
  subscribeTimeDisplayMode,
  toggleTimeDisplayMode,
} from "./time-display";

/** Minimal localStorage stand-in for the node test environment. */
class FakeStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

const g = globalThis as { localStorage?: unknown };
let storage: FakeStorage;

beforeEach(() => {
  storage = new FakeStorage();
  g.localStorage = storage;
  _resetTimeDisplayForTests();
});

afterEach(() => {
  _resetTimeDisplayForTests();
  delete g.localStorage;
  vi.useRealTimers();
});

describe("time display mode store", () => {
  it("defaults to age with no stored preference", () => {
    expect(getTimeDisplayMode()).toBe("age");
  });

  it("toggles age → absolute → age", () => {
    toggleTimeDisplayMode();
    expect(getTimeDisplayMode()).toBe("absolute");
    toggleTimeDisplayMode();
    expect(getTimeDisplayMode()).toBe("age");
  });

  it("notifies subscribers on every change", () => {
    const listener = vi.fn();
    subscribeTimeDisplayMode(listener);
    setTimeDisplayMode("absolute");
    setTimeDisplayMode("age");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("does not notify when set to the current mode", () => {
    const listener = vi.fn();
    subscribeTimeDisplayMode(listener);
    setTimeDisplayMode("age");
    expect(listener).not.toHaveBeenCalled();
  });

  it("stops notifying after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTimeDisplayMode(listener);
    unsubscribe();
    setTimeDisplayMode("absolute");
    expect(listener).not.toHaveBeenCalled();
  });

  it("persists the mode to localStorage", () => {
    setTimeDisplayMode("absolute");
    expect(storage.getItem(TIME_MODE_STORAGE_KEY)).toBe("absolute");
  });

  it("reads the persisted mode on a fresh session", () => {
    setTimeDisplayMode("absolute");
    _resetTimeDisplayForTests(); // simulate a new page load with same storage
    expect(getTimeDisplayMode()).toBe("absolute");
  });

  it("treats garbage stored values as age", () => {
    storage.setItem(TIME_MODE_STORAGE_KEY, "sidereal");
    expect(getTimeDisplayMode()).toBe("age");
  });

  it("survives a throwing storage (privacy mode)", () => {
    g.localStorage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
    };
    expect(getTimeDisplayMode()).toBe("age");
    expect(() => setTimeDisplayMode("absolute")).not.toThrow();
    expect(getTimeDisplayMode()).toBe("absolute");
  });

  it("works without any localStorage at all (SSR)", () => {
    delete g.localStorage;
    expect(getTimeDisplayMode()).toBe("age");
    expect(() => toggleTimeDisplayMode()).not.toThrow();
    expect(getTimeDisplayMode()).toBe("absolute");
  });
});

describe("shared age ticker", () => {
  it("runs ONE interval no matter how many subscribers", () => {
    vi.useFakeTimers();
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();
    subscribeAgeTick(a);
    subscribeAgeTick(b);
    subscribeAgeTick(c);
    expect(ageTickSubscriberCount()).toBe(3);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("notifies every subscriber on each tick", () => {
    vi.useFakeTimers();
    const a = vi.fn();
    const b = vi.fn();
    subscribeAgeTick(a);
    subscribeAgeTick(b);
    vi.advanceTimersByTime(1000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(a).toHaveBeenCalledTimes(4);
    expect(b).toHaveBeenCalledTimes(4);
  });

  it("keeps ticking remaining subscribers when one leaves", () => {
    vi.useFakeTimers();
    const a = vi.fn();
    const b = vi.fn();
    const unsubscribeA = subscribeAgeTick(a);
    subscribeAgeTick(b);
    unsubscribeA();
    vi.advanceTimersByTime(2000);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("skips ticks while the document is hidden and resumes when visible", () => {
    vi.useFakeTimers();
    const gd = globalThis as { document?: { visibilityState: string } };
    gd.document = { visibilityState: "hidden" };
    try {
      const a = vi.fn();
      subscribeAgeTick(a);
      vi.advanceTimersByTime(3000);
      expect(a).not.toHaveBeenCalled();
      gd.document.visibilityState = "visible";
      vi.advanceTimersByTime(1000);
      expect(a).toHaveBeenCalledTimes(1);
    } finally {
      delete gd.document;
    }
  });

  it("clears the interval when the last subscriber leaves and restarts on demand", () => {
    vi.useFakeTimers();
    const a = vi.fn();
    const unsubscribe = subscribeAgeTick(a);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(a).not.toHaveBeenCalled();

    const b = vi.fn();
    subscribeAgeTick(b);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(b).toHaveBeenCalledTimes(1);
  });
});

describe("formatAbsoluteTime", () => {
  it("renders an em dash for missing timestamps", () => {
    expect(formatAbsoluteTime(null)).toBe("—");
    expect(formatAbsoluteTime(undefined)).toBe("—");
    expect(formatAbsoluteTime(0)).toBe("—");
  });

  it("includes the year only for other years", () => {
    const now = Math.floor(Date.now() / 1000);
    const currentYear = String(new Date().getFullYear());
    expect(formatAbsoluteTime(now)).not.toContain(currentYear);

    const y2021 = Math.floor(Date.UTC(2021, 5, 15, 12, 0, 0) / 1000);
    expect(formatAbsoluteTime(y2021)).toContain("2021");
  });

  it("renders a localized time with seconds precision", () => {
    const out = formatAbsoluteTime(Math.floor(Date.now() / 1000));
    // locale-agnostic: expect at least h:mm:ss digit groups somewhere
    expect(out).toMatch(/\d{1,2}.\d{2}.\d{2}/);
  });
});
