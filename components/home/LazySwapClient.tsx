"use client";

import dynamic from "next/dynamic";

const SwapClient = dynamic(
  () => import("@/app/swap/SwapClient").then((m) => m.SwapClient),
  {
    ssr: false,
    loading: () => (
      <div className="h-[420px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />
    ),
  },
);

export function LazySwapClient() {
  return <SwapClient />;
}
