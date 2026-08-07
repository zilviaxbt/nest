"use client";

import dynamic from "next/dynamic";

const SwapClient = dynamic(
  () => import("@/app/swap/SwapClient").then((m) => m.SwapClient),
  {
    ssr: false,
    loading: () => <div className="skeleton h-[420px] w-full rounded-lg" />,
  },
);

export function LazySwapClient() {
  return <SwapClient />;
}
