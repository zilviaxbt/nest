import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFeeTier } from "../types";

/**
 * useNestFeeTier runs in a node test environment with no DOM and no renderer,
 * so — like usePoll.test.ts — these tests stand up a minimal React (state,
 * refs, callbacks memoized on deps, effects with cleanup-before-re-run, and
 * StrictMode's cleanup-then-setup replay) plus a stub document for usePoll's
 * visibility handling. The real usePoll drives the ticks, so the hook and the
 * poller are exercised together.
 *
 * The contract under test (a money-path hook): the mount and wallet-switch
 * loads run from an effect, outside usePoll's in-flight record, so a 30s tick
 * that lands while one is still out must join it — never abort it, never
 * start a second request — while a wallet switch must still abort the old
 * wallet's request and load the new wallet's tier. A load stuck past
 * usePoll's wedge ceiling is the one exception: it is aborted and replaced.
 */
const harness = vi.hoisted(() => {
  type EffectSlot = {
    kind: "effect";
    deps: unknown[] | undefined;
    create: () => void | (() => void);
    cleanup: (() => void) | undefined;
  };
  type RefSlot = { kind: "ref"; ref: { current: unknown } };
  type StateSlot = { kind: "state"; value: unknown };
  type CallbackSlot = { kind: "callback"; fn: unknown; deps: unknown[] };
  type Slot = EffectSlot | RefSlot | StateSlot | CallbackSlot;

  let slots: Slot[] = [];
  let cursor = 0;
  let pending: Array<() => void> = [];

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) =>
    !prev ||
    !next ||
    prev.length !== next.length ||
    next.some((d, j) => !Object.is(d, prev[j]));

  function useState<T>(initial: T): [T, (next: T | ((prev: T) => T)) => void] {
    const i = cursor++;
    if (!slots[i]) slots[i] = { kind: "state", value: initial };
    const slot = slots[i] as StateSlot;
    const set = (next: T | ((prev: T) => T)) => {
      slot.value =
        typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
    };
    return [slot.value as T, set];
  }

  function useRef<T>(initial: T): { current: T } {
    const i = cursor++;
    if (!slots[i]) slots[i] = { kind: "ref", ref: { current: initial } };
    return (slots[i] as RefSlot).ref as { current: T };
  }

  function useCallback<T>(fn: T, deps: unknown[]): T {
    const i = cursor++;
    const prev = slots[i] as CallbackSlot | undefined;
    if (prev && !depsChanged(prev.deps, deps)) return prev.fn as T;
    slots[i] = { kind: "callback", fn, deps };
    return fn;
  }

  function useEffect(create: () => void | (() => void), deps?: unknown[]) {
    const i = cursor++;
    const prev = slots[i] as EffectSlot | undefined;
    if (!prev) slots[i] = { kind: "effect", deps: undefined, create, cleanup: undefined };
    const slot = slots[i] as EffectSlot;
    if (prev && !depsChanged(prev.deps, deps)) return;
    pending.push(() => {
      slot.cleanup?.();
      slot.create = create;
      const cleanup = create();
      slot.deps = deps;
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    });
  }

  /** Render, then flush effects like a commit would; returns the hook's value. */
  function render<T>(hook: () => T): T {
    cursor = 0;
    pending = [];
    const out = hook();
    for (const flush of pending) flush();
    pending = [];
    return out;
  }

  /** StrictMode's dev replay: every live cleanup, then every setup again. */
  function replayEffects() {
    const effects = slots.filter((s): s is EffectSlot => s.kind === "effect");
    for (const e of effects) {
      e.cleanup?.();
      e.cleanup = undefined;
    }
    for (const e of effects) {
      const cleanup = e.create();
      e.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }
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

  return { useState, useRef, useCallback, useEffect, render, replayEffects, unmount };
});

vi.mock("react", () => ({
  useState: harness.useState,
  useRef: harness.useRef,
  useCallback: harness.useCallback,
  useEffect: harness.useEffect,
}));

const client = vi.hoisted(() => ({ fetchFeeTier: vi.fn() }));
vi.mock("../client", () => ({ fetchFeeTier: client.fetchFeeTier }));

import { useNestFeeTier } from "./useNestFeeTier";

const WALLET_A = "0x00000000000000000000000000000000000000a1";
const WALLET_B = "0x00000000000000000000000000000000000000b2";
const TIER_1 = { tier: 1, name: "Tier 1" } as NestFeeTier;
const TIER_2 = { tier: 2, name: "Tier 2" } as NestFeeTier;
const TIER_3 = { tier: 3, name: "Tier 3" } as NestFeeTier;

/** The hook's poll cadence (REFRESH_INTERVAL_MS). */
const TICK_MS = 30_000;

type FeeTierCall = {
  address: string | null;
  signal: AbortSignal;
  resolve: (tier: NestFeeTier) => void;
  reject: (err: unknown) => void;
};

describe("useNestFeeTier", () => {
  let calls: FeeTierCall[];

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { document?: unknown }).document = {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    };
    calls = [];
    client.fetchFeeTier.mockReset();
    // Every request stays out until the test resolves it; an abort rejects
    // it, the way fetch does.
    client.fetchFeeTier.mockImplementation(
      (address: string | null, signal: AbortSignal) =>
        new Promise<NestFeeTier>((resolve, reject) => {
          calls.push({ address, signal, resolve, reject });
          signal.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        }),
    );
  });

  afterEach(() => {
    harness.unmount();
    vi.useRealTimers();
    delete (globalThis as { document?: unknown }).document;
  });

  const renderHook = (address: string | null) =>
    harness.render(() => useNestFeeTier(address));
  // Lets the load chain and usePoll's settle bookkeeping run.
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it("a tick that lands during the slow mount load joins it: no abort, no second request", async () => {
    renderHook(WALLET_A);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.address).toBe(WALLET_A);
    expect(renderHook(WALLET_A).loading).toBe(true);

    vi.advanceTimersByTime(TICK_MS); // first tick; the mount load is still out
    expect(client.fetchFeeTier).toHaveBeenCalledTimes(1);
    expect(calls[0]!.signal.aborted).toBe(false);

    calls[0]!.resolve(TIER_2);
    await flush();
    const settled = renderHook(WALLET_A);
    expect(settled.feeTier).toBe(TIER_2);
    expect(settled.loading).toBe(false);

    vi.advanceTimersByTime(TICK_MS); // nothing out now: the cadence loads again
    expect(calls).toHaveLength(2);
    expect(calls[1]!.address).toBe(WALLET_A);
  });

  it("a wallet switch still aborts the old wallet's request and loads the new wallet's tier", async () => {
    renderHook(WALLET_A);
    renderHook(WALLET_B); // switch while A's load is still out
    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.address).toBe(WALLET_B);
    expect(calls[1]!.signal.aborted).toBe(false);

    await flush();
    // The aborted load must not clear loading for the new wallet.
    expect(renderHook(WALLET_B).loading).toBe(true);

    vi.advanceTimersByTime(TICK_MS); // a tick now joins B's load, not A's
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal.aborted).toBe(false);

    calls[0]!.resolve(TIER_1); // already rejected by the abort: can't land
    calls[1]!.resolve(TIER_3);
    await flush();
    const settled = renderHook(WALLET_B);
    expect(settled.feeTier).toBe(TIER_3);
    expect(settled.loading).toBe(false);
  });

  it("a load stuck past usePoll's wedge ceiling is aborted and replaced, not joined forever", async () => {
    renderHook(WALLET_A);
    // The 30s tick joins the mount load, so usePoll's own record of it starts
    // there; the 60s tick is skipped. Nothing new goes out.
    vi.advanceTimersByTime(3 * TICK_MS - 1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal.aborted).toBe(false);

    // 90s: usePoll has waited its full 60s ceiling, and the mount load (out
    // since 0s) is past it too, so the hook stops joining it.
    vi.advanceTimersByTime(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.address).toBe(WALLET_A);

    await flush();
    // The stuck load's abort must not end the replacement's loading state.
    expect(renderHook(WALLET_A).loading).toBe(true);

    calls[1]!.resolve(TIER_2);
    await flush();
    const settled = renderHook(WALLET_A);
    expect(settled.feeTier).toBe(TIER_2);
    expect(settled.loading).toBe(false);
  });

  it("after a wallet switch, the previous wallet's tier is not shown while the new wallet's load is out", async () => {
    renderHook(WALLET_A);
    calls[0]!.resolve(TIER_3);
    await flush();
    expect(renderHook(WALLET_A).feeTier).toBe(TIER_3);

    // The switch render itself, before its effects ran, already hides A's tier.
    expect(renderHook(WALLET_B).feeTier).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.address).toBe(WALLET_B);
    const switched = renderHook(WALLET_B);
    expect(switched.feeTier).toBeNull();
    expect(switched.loading).toBe(true);

    calls[1]!.resolve(TIER_1);
    await flush();
    const settled = renderHook(WALLET_B);
    expect(settled.feeTier).toBe(TIER_1);
    expect(settled.loading).toBe(false);
  });

  it("if the new wallet's load fails, the previous wallet's tier never stands in for it; the next tick loads it", async () => {
    renderHook(WALLET_A);
    calls[0]!.resolve(TIER_3);
    await flush();

    renderHook(WALLET_B);
    calls[1]!.reject(new Error("HTTP 502"));
    await flush();
    const failed = renderHook(WALLET_B);
    expect(failed.feeTier).toBeNull();
    expect(failed.loading).toBe(false);

    vi.advanceTimersByTime(TICK_MS);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.address).toBe(WALLET_B);
    calls[2]!.resolve(TIER_1);
    await flush();
    expect(renderHook(WALLET_B).feeTier).toBe(TIER_1);
  });

  it("a transient failure keeps the last known tier for the same wallet", async () => {
    renderHook(WALLET_A);
    calls[0]!.resolve(TIER_2);
    await flush();

    vi.advanceTimersByTime(TICK_MS);
    expect(calls).toHaveLength(2);
    calls[1]!.reject(new Error("HTTP 502"));
    await flush();
    const kept = renderHook(WALLET_A);
    expect(kept.feeTier).toBe(TIER_2);
    expect(kept.loading).toBe(false);
  });

  it("the tier ladder, the same for every wallet, stays available through a switch", async () => {
    const ladder = [{ tier: 1, name: "Tier 1" }] as NestFeeTier["tiers"];
    renderHook(WALLET_A);
    calls[0]!.resolve({ ...TIER_3, tiers: ladder });
    await flush();

    const switched = renderHook(WALLET_B);
    expect(switched.feeTier).toBeNull();
    expect(switched.tiers).toBe(ladder);
  });

  it("the same wallet in a different letter case keeps its tier", async () => {
    const checksummed = "0x00000000000000000000000000000000000000Aa";
    renderHook(checksummed);
    calls[0]!.resolve(TIER_2);
    await flush();

    // A new address string re-runs the load, but the tier on screen still belongs to this wallet.
    const lower = renderHook(checksummed.toLowerCase());
    expect(lower.feeTier).toBe(TIER_2);
  });

  it("never joins an aborted load: StrictMode's effect replay starts a fresh one", async () => {
    renderHook(WALLET_A);
    harness.replayEffects(); // cleanup aborts the mount load, setup loads again
    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.address).toBe(WALLET_A);
    expect(calls[1]!.signal.aborted).toBe(false);

    calls[1]!.resolve(TIER_2);
    await flush();
    const settled = renderHook(WALLET_A);
    expect(settled.feeTier).toBe(TIER_2);
    expect(settled.loading).toBe(false);
  });
});
