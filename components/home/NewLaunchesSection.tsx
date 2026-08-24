"use client";

/**
 * Home launchpads strip — renders the shared LaunchCard organism from
 * components/launches (the app/launchpads reference version). The old local
 * copy of the card — with its pre-Aurora hover glow, scale transform, and raw
 * hsl avatar tint — is gone; helpers come from the same shared module so this
 * strip can never drift from the launchpads page again.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { usePoll } from "@/lib/hooks/usePoll";
import Link from "next/link";
import type { Launch } from "@/lib/types";
import { useTokenImages } from "@/lib/token-image-cache";
import { LaunchCard } from "@/components/launches/LaunchCard";
import {
  graduationProgress,
  launchAssetId,
} from "@/components/launches/launch-helpers";
import { padChipForLaunch } from "@/components/launches/launchpad-registry";

/* ─── Main section for home page ─── */
export function NewLaunchesSection() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [loading, setLoading] = useState(true);

  // Re-poll so new launches appear without a reload — via the shared usePoll
  // (pauses fully while hidden). 45s cadence: continuous polling rebuilds the
  // BFF cache roughly once per interval, and on the disk-bound box a slower
  // honest drip beats a fast one. Failure rule (review-pinned): an HTTP error
  // OR a transient empty payload while rows are showing keeps the last good
  // list — a blip must never blank a populated strip.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  usePoll(
    async () => {
      try {
        const r = await fetch("/api/launches");
        if (!r.ok) return; // keep last good — 429/5xx is a blip, not a truth
        const data = await r.json();
        const list = (Array.isArray(data) ? data : (data.launches ?? [])) as Launch[];
        if (!alive.current) return;
        setLaunches((prev) => (list.length === 0 && prev.length > 0 ? prev : list));
      } catch {
        /* keep the last good list */
      } finally {
        if (alive.current) setLoading(false);
      }
    },
    { intervalMs: 45_000 },
  );

  const launchAssetIds = useMemo(() => {
    return launches
      .map((l) => launchAssetId(l))
      .filter((id): id is string => id !== null);
  }, [launches]);
  const images = useTokenImages(launchAssetIds);

  // Closest to graduating first
  const hotLaunches = useMemo(
    () =>
      [...launches]
        .filter((l) => {
          const s = l.sale_status?.toLowerCase();
          return !s || s === "ongoing" || s === "active" || s === "live";
        })
        .sort((a, b) => {
          const pa = graduationProgress(a) ?? -1;
          const pb = graduationProgress(b) ?? -1;
          if (pb !== pa) return pb - pa;
          const ta = a.created_at ? Date.parse(a.created_at) : 0;
          const tb = b.created_at ? Date.parse(b.created_at) : 0;
          return tb - ta;
        }),
    [launches]
  );

  if (loading) {
    return (
      <section className="min-w-0 w-full overflow-hidden">
        <div className="mb-2 flex items-center gap-3">
          <h2 className="terminal-title">Launchpads</h2>
        </div>
        <div className="flex gap-2 overflow-hidden">
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              className="skeleton flex-shrink-0 w-[120px] aspect-[3/4] rounded-xl"
            />
          ))}
        </div>
      </section>
    );
  }

  if (hotLaunches.length === 0) return null;

  return (
    <section className="min-w-0 w-full overflow-hidden">
      <div className="mb-2 flex items-center gap-3">
        <h2 className="terminal-title">Launchpads</h2>
        <span className="font-mono text-[10px] text-muted-foreground/60">
          closest to graduating
        </span>
        <Link
          href="/launchpads"
          className="terminal-title ml-auto rounded transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          View all →
        </Link>
      </div>
      <div className="flex min-w-0 gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
        {hotLaunches.slice(0, 12).map((launch, i) => (
          <div
            key={launchAssetId(launch) ?? launch.vault_address ?? i}
            className="flex-shrink-0 w-[100px] sm:w-[110px]"
          >
            <LaunchCard
              launch={launch}
              images={images}
              rank={i + 1}
              pad={padChipForLaunch(launch)}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
