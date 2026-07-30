"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

type WhenVisibleProps = {
  children: ReactNode;
  /** Placeholder while off-screen (keeps layout stable). */
  fallback?: ReactNode;
  /** Expand the observe box so mounts start slightly before scroll-in. */
  rootMargin?: string;
  /** Minimum height for the sentinel when no fallback is provided. */
  minHeight?: number | string;
};

/**
 * Mounts children once the sentinel enters (or nears) the viewport.
 * Stays mounted after first reveal so data hooks don't remount on scroll.
 */
export function WhenVisible({
  children,
  fallback = null,
  rootMargin = "200px 0px",
  minHeight,
}: WhenVisibleProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el) return;

    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin, threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible, rootMargin]);

  if (visible) return <>{children}</>;

  return (
    <div ref={ref} style={minHeight != null ? { minHeight } : undefined}>
      {fallback}
    </div>
  );
}
