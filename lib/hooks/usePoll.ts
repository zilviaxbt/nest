"use client";

import { useEffect, useRef } from "react";

type UsePollOptions = {
  intervalMs: number;
  immediate?: boolean;
  enabled?: boolean;
};

/**
 * Run a callback on an interval; pauses while the document tab is hidden.
 *
 * `immediate` fires the callback when the poll arms — on mount, or when
 * `enabled` flips true (a multichart tile scrolling into view). A mid-flight
 * `intervalMs` change only reschedules the next tick; it never re-fires
 * synchronously, because a desk resizing past 9 tiles rescales every visible
 * tile's interval in the same commit and a refire per poller would burst the
 * backend.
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

  useEffect(() => {
    if (!enabled) {
      armedRef.current = false;
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const run = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      void cbRef.current();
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
