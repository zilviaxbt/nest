import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * usePoll runs in a node test environment with no DOM and no renderer, so
 * these tests stand up the two things the hook touches: a minimal React
 * (useRef slots that persist across renders, useEffect with Object.is deps
 * diffing and cleanup-before-re-run — the exact semantics the hook leans on)
 * and a stub document carrying visibilityState + visibilitychange.
 *
 * The behavior under contract: the immediate run happens once per arming
 * (mount, or enabled flipping true), and an intervalMs change only
 * reschedules the next tick — it must NOT re-fire synchronously, because a
 * multichart desk resizing past 9 tiles rescales every visible tile's
 * interval at once (see PairDetailClient's scaleMs pollers).
 */
const harness = vi.hoisted(() => {
  type EffectSlot = {
    kind: "effect";
    deps: unknown[] | undefined;
    cleanup: (() => void) | undefined;
  };
  type RefSlot = { kind: "ref"; ref: { current: unknown } };

  let slots: Array<EffectSlot | RefSlot> = [];
  let cursor = 0;
  let pending: Array<() => void> = [];

  function useRef<T>(initial: T): { current: T } {
    const i = cursor++;
    let slot = slots[i] as RefSlot | undefined;
    if (!slot) {
      slot = { kind: "ref", ref: { current: initial } };
      slots[i] = slot;
    }
    return slot.ref as { current: T };
  }

  function useEffect(create: () => void | (() => void), deps?: unknown[]) {
    const i = cursor++;
    const prev = slots[i] as EffectSlot | undefined;
    if (!prev) slots[i] = { kind: "effect", deps: undefined, cleanup: undefined };
    const slot = slots[i] as EffectSlot;
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((d, j) => !Object.is(d, (prev.deps as unknown[])[j]));
    if (!changed) return;
    pending.push(() => {
      slot.cleanup?.();
      const cleanup = create();
      slot.deps = deps;
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    });
  }

  /** Render the component function, then flush effects like a commit would. */
  function render(component: () => void) {
    cursor = 0;
    pending = [];
    component();
    for (const flush of pending) flush();
    pending = [];
  }

  /** Run every live cleanup and drop all state, like a real unmount. */
  function unmount() {
    for (const slot of slots) {
      if (slot.kind === "effect") slot.cleanup?.();
    }
    slots = [];
    cursor = 0;
    pending = [];
  }

  return { useRef, useEffect, render, unmount };
});

vi.mock("react", () => ({
  useRef: harness.useRef,
  useEffect: harness.useEffect,
}));

import { usePoll } from "./usePoll";

type FakeDocument = {
  visibilityState: "visible" | "hidden";
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
  dispatch: (type: string) => void;
};

function installFakeDocument(): FakeDocument {
  const listeners = new Map<string, Set<() => void>>();
  const doc: FakeDocument = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  (globalThis as { document?: unknown }).document = doc;
  return doc;
}

describe("usePoll", () => {
  let doc: FakeDocument;

  beforeEach(() => {
    vi.useFakeTimers();
    doc = installFakeDocument();
  });

  afterEach(() => {
    harness.unmount();
    vi.useRealTimers();
    delete (globalThis as { document?: unknown }).document;
  });

  const mount = (cb: () => void, opts: Parameters<typeof usePoll>[1]) =>
    harness.render(() => usePoll(cb, opts));

  it("fires once on mount when immediate, then ticks on the cadence", () => {
    const cb = vi.fn();
    mount(cb, { intervalMs: 1_000 });
    expect(cb).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    expect(cb).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(cb).toHaveBeenCalledTimes(3);
  });

  it("does NOT re-fire when intervalMs changes; the next tick lands at the new cadence", () => {
    const cb = vi.fn();
    mount(cb, { intervalMs: 1_000 });
    vi.advanceTimersByTime(1_000);
    expect(cb).toHaveBeenCalledTimes(2);

    // The desk grows past 9 tiles: every poller's interval rescales at once.
    mount(cb, { intervalMs: 3_000 });
    expect(cb).toHaveBeenCalledTimes(2); // no synchronous refire

    vi.advanceTimersByTime(2_999);
    expect(cb).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalledTimes(3); // next tick at the new interval

    vi.advanceTimersByTime(3_000);
    expect(cb).toHaveBeenCalledTimes(4); // cadence continues at the new interval
  });

  it("with immediate: false, waits a full tick on mount and stays quiet on interval change", () => {
    const cb = vi.fn();
    mount(cb, { intervalMs: 1_000, immediate: false });
    expect(cb).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(cb).toHaveBeenCalledTimes(1);

    mount(cb, { intervalMs: 2_000, immediate: false });
    expect(cb).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it("still fires immediately each time enabled flips true (tile reveal, backfill banner)", () => {
    const cb = vi.fn();
    mount(cb, { intervalMs: 1_000, enabled: false });
    expect(cb).not.toHaveBeenCalled();

    mount(cb, { intervalMs: 1_000, enabled: true });
    expect(cb).toHaveBeenCalledTimes(1); // arming fires

    mount(cb, { intervalMs: 1_000, enabled: false });
    vi.advanceTimersByTime(5_000);
    expect(cb).toHaveBeenCalledTimes(1); // disabled: timer gone

    mount(cb, { intervalMs: 1_000, enabled: true });
    expect(cb).toHaveBeenCalledTimes(2); // re-arming fires again
  });

  it("pauses while the tab is hidden and catches up on return", () => {
    const cb = vi.fn();
    mount(cb, { intervalMs: 1_000 });
    expect(cb).toHaveBeenCalledTimes(1);

    doc.visibilityState = "hidden";
    doc.dispatch("visibilitychange");
    vi.advanceTimersByTime(5_000);
    expect(cb).toHaveBeenCalledTimes(1);

    doc.visibilityState = "visible";
    doc.dispatch("visibilitychange");
    expect(cb).toHaveBeenCalledTimes(2); // catch-up fetch on return
    vi.advanceTimersByTime(1_000);
    expect(cb).toHaveBeenCalledTimes(3);
  });

  it("stops ticking after unmount", () => {
    const cb = vi.fn();
    mount(cb, { intervalMs: 1_000 });
    harness.unmount();
    vi.advanceTimersByTime(5_000);
    expect(cb).toHaveBeenCalledTimes(1); // only the mount fire
  });
});
