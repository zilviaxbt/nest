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
    <section className="rounded border border-border bg-card px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="terminal-title mr-1">Recently claimed</p>
        {/* Identity chips stay rounded-full — avatars are market objects. */}
        {profiles.map((profile) => (
          <Link
            key={profile.address}
            href={`/explorer/address/${profile.address}`}
            title={profile.address}
            className="flex max-w-[12rem] items-center gap-1.5 rounded-full border border-border bg-muted/20 py-1 pl-1 pr-2.5 transition-colors duration-150 hover:border-foreground/25 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ProfileAvatarThumb profile={profile} size={20} />
            <span className="truncate text-xs font-medium text-foreground">
              {profile.displayName}
            </span>
          </Link>
        ))}
        <Link href="/social" className="text-[11px] text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          View community →
        </Link>
      </div>
    </section>
  );
}
