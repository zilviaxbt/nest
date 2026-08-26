"use client";

/**
 * Social widget (owner ruling 2026-08-26: the Guild & Friends placeholder
 * becomes "Social" and shows the /social page itself in widget format) —
 * the SAME SocialClient the page renders, mounted in a scrollable cell.
 * The one difference: the page server-renders its first Community listing;
 * a dashboard cell has no server pass, so this wrapper fetches that first
 * page client-side and degrades to an empty directory on a hiccup, exactly
 * as the page does.
 */

import { useEffect, useState } from "react";
import { SocialClient } from "@/app/social/SocialClient";
import { PROFILE_DIRECTORY_PAGE_SIZE } from "@/lib/profile/directory-display";
import type { PublicProfile } from "@/lib/profile/types";

export function SocialWidget() {
  const [dir, setDir] = useState<{ items: PublicProfile[]; total: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          `/api/profile/directory?limit=${PROFILE_DIRECTORY_PAGE_SIZE}&offset=0`,
        );
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { items?: PublicProfile[]; total?: number };
        if (cancelled) return;
        setDir({ items: data.items ?? [], total: data.total ?? 0 });
      } catch {
        if (!cancelled) setDir({ items: [], total: 0 });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (dir === null) {
    return (
      <div className="space-y-2 p-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="skeleton h-10 rounded" />
        ))}
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto p-3">
      <SocialClient directoryItems={dir.items} directoryTotal={dir.total} />
    </div>
  );
}
