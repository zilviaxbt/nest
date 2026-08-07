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

function PairDetailSkeleton() {
  return (
    <div className="space-y-4">
      <div className="h-10 w-full max-w-md motion-safe:animate-pulse rounded-lg bg-muted/20" />
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="h-[420px] min-w-0 flex-1 motion-safe:animate-pulse rounded-lg bg-muted/20" />
        <div className="h-[420px] w-full shrink-0 motion-safe:animate-pulse rounded-lg bg-muted/20 lg:w-[400px]" />
      </div>
      <div className="h-48 w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />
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
