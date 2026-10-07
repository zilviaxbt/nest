"use client";

import { useEffect, useRef } from "react";

type UsePollOptions = {
  intervalMs: number;
  immediate?: boolean;
  enabled?: boolean;
};

/**
 * A run still pending after this long is presumed wedged (a promise that will
 * never settle) and stops gating the poll. Four times the BFF's 15s upstream
 * timeout, so an honestly slow request never trips it; it exists only so one
 * lost promise can't silence a poller for the life of the page. Exported for
 * callers that single-flight their own reads beside usePoll (the pair page's
 * candles), so both stop waiting on a stuck read after the same time.
 */
export const POLL_WEDGED_RUN_MS = 60_000;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | null | undefined)?.then === "function";
}

/**
 * Run a callback on an interval; pauses while the document tab is hidden.
 *
 * `immediate` fires the callback when the poll arms — on mount, or when
 * `enabled` flips true (a multichart tile scrolling into view). A mid-flight
 * `intervalMs` change only reschedules the next tick; it never re-fires
 * synchronously, because a desk resizing past 9 tiles rescales every visible
 * tile's interval in the same commit and a refire per poller would burst the
 * backend.
 *
 * One run at a time: when the callback returns a promise, every tick (and the
 * visible-again catch-up) that lands before it settles is skipped, and the
 * first tick after it settles runs normally. Without this a 5s poll against a
 * backend answering in 15s stacks three requests per viewer, which is how a
 * slow minute becomes an outage. usePoll never sees the response, so a
 * callback whose inputs can change while it is in flight (a pair, a wallet, a
 * filter) still guards its own writes against the newer inputs.
 */
export function usePoll(
  callback: () => void | Promise<void>,
  { intervalMs, immediate = true, enabled = true }: UsePollOptions,
) {
  const cbRef = useRef(callback);
  cbRef.current = callback;

  // True while the poll is armed. Survives an intervalMs re-arm (so the
  // immediate run stays a once-per-arming event), and clears when the poll
  // disables so the next enable fires immediately again.
  const armedRef = useRef(false);

  // The run whose promise hasn't settled yet, if any. Kept per hook instance
  // rather than per arming: an intervalMs re-arm or a disable/enable flip
  // while a request is out must not start a second one beside it.
  const inFlightRef = useRef<{ startedAt: number } | null>(null);

  useEffect(() => {
    if (!enabled) {
      armedRef.current = false;
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const run = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      const pending = inFlightRef.current;
      if (pending) {
        if (Date.now() - pending.startedAt < POLL_WEDGED_RUN_MS) return; // still out: skip this tick
        inFlightRef.current = null;
      }
      const result = cbRef.current();
      if (!isPromiseLike(result)) return;
      const entry = { startedAt: Date.now() };
      inFlightRef.current = entry;
      // Only ever retire our own entry: a run that outlived the wedge ceiling
      // has already been replaced. finally() passes a rejection through
      // unhandled, exactly as the bare `void callback()` did before.
      void Promise.resolve(result).finally(() => {
        if (inFlightRef.current === entry) inFlightRef.current = null;
      });
    };

    const start = () => {
      if (timer) clearInterval(timer);
      timer = setInterval(run, intervalMs);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        run();
        start();
      } else if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    };

    if (immediate && !armedRef.current) run();
    armedRef.current = true;
    start();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, immediate, enabled]);
}
