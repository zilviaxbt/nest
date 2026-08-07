"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { Pool } from "@/lib/types";

const PairDetailClient = dynamic(
  () => import("./PairDetailClient").then((m) => m.PairDetailClient),
  {
    ssr: false,
    loading: () => <PairDetailSkeleton />,
  },
);

/** Geometry-matched to the Aurora pair organism (page-header strip,
 * masthead, chart + panel, trades card); numbers never skeleton — these
 * blocks hold layout only, with the sanctioned two-step .skeleton breathe. */
function PairDetailSkeleton() {
  return (
    <div className="space-y-4">
      <div className="skeleton h-10 w-full max-w-md rounded-lg" />
      <div className="skeleton h-16 w-full max-w-lg rounded-lg" />
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="skeleton h-[420px] min-w-0 flex-1 rounded-lg" />
        <div className="skeleton h-[420px] w-full shrink-0 rounded-lg lg:w-[400px]" />
      </div>
      <div className="skeleton h-48 w-full rounded-lg" />
    </div>
  );
}

type PairDetailShellProps = {
  pool: Pool;
  poolAddress: string;
};

/**
 * Defers the heavy pair client (chart, swap, bubble maps) until after first paint,
 * matching TokenDetailClient so /pair routes don't block on those bundles.
 */
export function PairDetailShell({ pool, poolAddress }: PairDetailShellProps) {
  const [mount, setMount] = useState(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setMount(true));
    return () => cancelAnimationFrame(id);
  }, []);

  if (!mount) return <PairDetailSkeleton />;

  return <PairDetailClient pool={pool} poolAddress={poolAddress} />;
}
