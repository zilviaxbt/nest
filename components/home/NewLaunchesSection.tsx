"use client";

/**
 * Home launchpads strip — renders the shared LaunchCard organism from
 * components/launches (the app/launchpads reference version). The old local
 * copy of the card — with its pre-Aurora hover glow, scale transform, and raw
 * hsl avatar tint — is gone; helpers come from the same shared module so this
 * strip can never drift from the launchpads page again.
 */

import { useEffect, useState, useMemo } from "react";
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

  // Re-poll on the BFF's own cache rhythm so new launches appear without a
  // reload. Costs the backend nothing extra: /api/launches is single-flight
  // cached (20s), so a poll inside that window is served from memory. Paused
  // while the tab is hidden — a background tab must not poll a disk-bound box.
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/launches")
        .then(async (r) => {
          if (!r.ok) return [];
          const data = await r.json();
          if (Array.isArray(data)) return data;
          return (data.launches ?? []) as Launch[];
        })
        .then((list) => {
          if (alive) setLaunches(list);
        })
        .catch(() => {
          /* keep the last good list — a blip must not blank the strip */
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    void load();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 20_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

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
