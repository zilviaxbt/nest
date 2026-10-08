import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestQuoteRequest, NestSwapQuote } from "../types";

/**
 * useSwapQuote runs in a node test environment with no DOM and no renderer,
 * so — like useNestFeeTier.test.ts — these tests stand up a minimal React
 * (state, refs, callbacks memoized on deps, effects with cleanup-before-re-run)
 * and drive the hook's debounce with fake timers.
 *
 * The contract under test (a money-path hook): a quote is priced for its
 * swapper (the fee tier) and bound to it server-side, so after a wallet switch
 * the previous wallet's quote, or quote error, is never returned for the new
 * wallet; the hook reads as loading, with no quote, until the new wallet's own
 * result lands. Same-wallet input changes behave exactly as before.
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

  /** Run every live cleanup and drop all state, like a real unmount. */
  function unmount() {
    for (const slot of slots) {
      if (slot.kind === "effect") slot.cleanup?.();
    }
    slots = [];
    cursor = 0;
    pending = [];
  }

  return { useState, useRef, useCallback, useEffect, render, unmount };
});

vi.mock("react", () => ({
  useState: harness.useState,
  useRef: harness.useRef,
  useCallback: harness.useCallback,
  useEffect: harness.useEffect,
}));

const client = vi.hoisted(() => {
  class SwapClientError extends Error {
    readonly code: string;
    constructor(body: { error: string; code: string }) {
      super(body.error);
      this.code = body.code;
    }
  }
  return { fetchQuote: vi.fn(), SwapClientError };
});
vi.mock("../client", () => ({
  fetchQuote: client.fetchQuote,
  SwapClientError: client.SwapClientError,
}));

import { useSwapQuote, type UseSwapQuoteInput } from "./useSwapQuote";

const WALLET_A = "0x00000000000000000000000000000000000000Aa" as const;
const WALLET_B = "0x00000000000000000000000000000000000000b2" as const;
const WETH = "0x00000000000000000000000000000000000000e1" as const;
const USDG = "0x00000000000000000000000000000000000000d2" as const;
const DEBOUNCE_MS = 400;

const quoteFor = (id: string) => ({ quoteId: id }) as NestSwapQuote;

type QuoteCall = {
  req: NestQuoteRequest;
  signal: AbortSignal;
  resolve: (quote: NestSwapQuote) => void;
  reject: (err: unknown) => void;
};

describe("useSwapQuote", () => {
  let calls: QuoteCall[];

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    client.fetchQuote.mockReset();
    // Every request stays out until the test settles it; an abort rejects it,
    // the way fetch does.
    client.fetchQuote.mockImplementation(
      (req: NestQuoteRequest, signal: AbortSignal) =>
        new Promise<{ quote: NestSwapQuote }>((resolve, reject) => {
          calls.push({ req, signal, resolve: (quote) => resolve({ quote }), reject });
          signal.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        }),
    );
  });

  afterEach(() => {
    harness.unmount();
    vi.useRealTimers();
  });

  const input = (swapper: `0x${string}` | null, amount = "1000"): UseSwapQuoteInput => ({
    swapper,
    tokenInChainId: 4663,
    tokenOutChainId: 4663,
    tokenIn: WETH,
    tokenOut: USDG,
    amount,
    slippageBps: 50,
  });
  const renderHook = (i: UseSwapQuoteInput) => harness.render(() => useSwapQuote(i));
  // Lets the fetch chain run.
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  /** Mounts with wallet A and lands quote `id` for it. */
  async function settledFor(swapper: `0x${string}`, id: string) {
    renderHook(input(swapper));
    vi.advanceTimersByTime(DEBOUNCE_MS);
    const call = calls[calls.length - 1]!;
    call.resolve(quoteFor(id));
    await flush();
    const out = renderHook(input(swapper));
    expect(out.quote?.quoteId).toBe(id);
    expect(out.loading).toBe(false);
    return call;
  }

  it("after a wallet switch, the previous wallet's quote is withheld and reads as loading until the new wallet's lands", async () => {
    await settledFor(WALLET_A, "qA");

    // The switch render itself already withholds A's quote; the new wallet's
    // request is still in its debounce, so the hook reads as loading.
    const switched = renderHook(input(WALLET_B));
    expect(switched.quote).toBeNull();
    expect(switched.loading).toBe(true);
    expect(renderHook(input(WALLET_B)).quote).toBeNull();

    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.req.swapper).toBe(WALLET_B);
    const out = renderHook(input(WALLET_B));
    expect(out.quote).toBeNull();
    expect(out.loading).toBe(true);

    calls[1]!.resolve(quoteFor("qB"));
    await flush();
    const settled = renderHook(input(WALLET_B));
    expect(settled.quote?.quoteId).toBe("qB");
    expect(settled.loading).toBe(false);
  });

  it("a late reply to the previous wallet's request never lands for the new wallet", async () => {
    renderHook(input(WALLET_A));
    vi.advanceTimersByTime(DEBOUNCE_MS); // A's request goes out and stays out

    renderHook(input(WALLET_B));
    vi.advanceTimersByTime(DEBOUNCE_MS); // B's request aborts A's
    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.resolve(quoteFor("qA")); // already rejected by the abort
    await flush();
    expect(renderHook(input(WALLET_B)).quote).toBeNull();

    calls[1]!.resolve(quoteFor("qB"));
    await flush();
    expect(renderHook(input(WALLET_B)).quote?.quoteId).toBe("qB");
  });

  it("the previous wallet's quote error is withheld too", async () => {
    renderHook(input(WALLET_A));
    vi.advanceTimersByTime(DEBOUNCE_MS);
    calls[0]!.reject(new client.SwapClientError({ error: "No route", code: "NO_ROUTE" }));
    await flush();
    const failed = renderHook(input(WALLET_A));
    expect(failed.errorCode).toBe("NO_ROUTE");
    expect(failed.error).toBe("No route");

    const switched = renderHook(input(WALLET_B));
    expect(switched.error).toBeNull();
    expect(switched.errorCode).toBeNull();
    expect(switched.quote).toBeNull();
    expect(switched.loading).toBe(true);
  });

  it("the same wallet in a different letter case keeps its quote", async () => {
    await settledFor(WALLET_A, "qA");
    const lower = renderHook(input(WALLET_A.toLowerCase() as `0x${string}`));
    expect(lower.quote?.quoteId).toBe("qA");
  });

  it("same-wallet input changes behave as before: the quote on hand stays through the debounce", async () => {
    await settledFor(WALLET_A, "qA");
    const changed = renderHook(input(WALLET_A, "2000"));
    expect(changed.quote?.quoteId).toBe("qA");
    expect(changed.loading).toBe(false);

    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.req.amount).toBe("2000");
    calls[1]!.resolve(quoteFor("qA2"));
    await flush();
    expect(renderHook(input(WALLET_A, "2000")).quote?.quoteId).toBe("qA2");
  });

  it("disconnecting clears the quote, and the next wallet starts clean", async () => {
    await settledFor(WALLET_A, "qA");
    renderHook(input(null)); // not ready: the effect clears everything
    const cleared = renderHook(input(null));
    expect(cleared.quote).toBeNull();
    expect(cleared.loading).toBe(false);

    const next = renderHook(input(WALLET_B));
    expect(next.quote).toBeNull();
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(calls[calls.length - 1]!.req.swapper).toBe(WALLET_B);
  });
});
