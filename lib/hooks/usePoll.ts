"use client";

import { useEffect, useRef } from "react";

type UsePollOptions = {
  intervalMs: number;
  immediate?: boolean;
  enabled?: boolean;
};

/** Run a callback on an interval; pauses while the document tab is hidden. */
export function usePoll(
  callback: () => void | Promise<void>,
  { intervalMs, immediate = true, enabled = true }: UsePollOptions,
) {
  const cbRef = useRef(callback);
  cbRef.current = callback;

  useEffect(() => {
    if (!enabled) return;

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

    if (immediate) run();
    start();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, immediate, enabled]);
}
