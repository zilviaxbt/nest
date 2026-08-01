"use client";

import Link from "next/link";

import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import type { PublicProfile } from "@/lib/profile/types";

/**
 * Compact "Recently claimed" chip strip on the explorer home — the
 * stumble-upon surface for profiles, sitting next to the latest blocks/txs.
 * Renders nothing when nobody has claimed yet, so the page looks identical to
 * the pre-profile era until there is something worth showing.
 *
 * Client component only for the avatar's broken-image fallback; the profiles
 * themselves arrive as server-rendered props, so the chips are crawlable.
 * Display names are public user content, rendered strictly as text.
 */
export function RecentProfilesStrip({ profiles }: { profiles: PublicProfile[] }) {
  if (profiles.length === 0) return null;

  return (
    <section className="rounded-xl border border-border bg-card/50 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Recently claimed
        </p>
        {profiles.map((profile) => (
          <Link
            key={profile.address}
            href={`/explorer/address/${profile.address}`}
            title={profile.address}
            className="flex max-w-[12rem] items-center gap-1.5 rounded-full border border-border bg-muted/20 py-1 pl-1 pr-2.5 transition-colors hover:border-primary/40 hover:bg-muted/40"
          >
            <ProfileAvatarThumb profile={profile} size={20} />
            <span className="truncate text-xs font-medium text-foreground">
              {profile.displayName}
            </span>
          </Link>
        ))}
        <Link href="/social" className="text-[11px] text-primary hover:underline">
          View community →
        </Link>
      </div>
    </section>
  );
}
