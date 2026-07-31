"use client";

import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * Continuously tracks whether an element intersects the viewport. Unlike
 * `WhenVisible` (which mounts once and stays), this reports both directions so
 * pollers can pause again when their tile scrolls back out of view.
 *
 * Starts `false` so offscreen consumers don't fire an initial burst of
 * fetches; environments without IntersectionObserver fail open to visible.
 */
export function useInView<T extends HTMLElement>(
  rootMargin = "0px",
): { ref: RefObject<T | null>; inView: boolean } {
  const ref = useRef<T | null>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        // Multiple records for one target arrive oldest→newest; last one wins.
        const last = entries[entries.length - 1];
        if (last) setInView(last.isIntersecting);
      },
      { rootMargin, threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [rootMargin]);

  return { ref, inView };
}
