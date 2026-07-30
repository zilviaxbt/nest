"use client";

import { useEffect, useState } from "react";
import { timeAgo, formatTimestamp } from "@/lib/explorer/format";

/** Live-updating relative time. Client-only to avoid SSR hydration drift. */
export function BlockAge({ ts, className }: { ts: number | null | undefined; className?: string }) {
  const [, force] = useState(0);
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  return (
    <span className={className} title={formatTimestamp(ts)} suppressHydrationWarning>
      {timeAgo(ts)}
    </span>
  );
}
