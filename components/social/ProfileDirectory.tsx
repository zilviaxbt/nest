"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";

import { ProfileAvatarThumb } from "@/components/social/ProfileIdentity";
import { ProfileSocialLinks } from "@/components/social/ProfileSocialLinks";
import { fetchProfileDirectory } from "@/lib/profile/client";
import {
  bioPreview,
  claimedAgoLabel,
  PROFILE_DIRECTORY_PAGE_SIZE,
} from "@/lib/profile/directory-display";
import type { PublicProfile } from "@/lib/profile/types";

/**
 * "Community" on /social — recently-claimed profiles as cards linking to
 * their explorer address page (the ONE canonical profile surface). The first
 * page arrives server-rendered from the page component (direct store read)
 * so the listing is crawlable; "Show more" pages client-side through
 * GET /api/profile/directory.
 *
 * Names and bios are public user content: rendered strictly as text nodes.
 */
export function ProfileDirectory({
  initialItems,
  initialTotal,
}: {
  initialItems: PublicProfile[];
  initialTotal: number;
}) {
  const [items, setItems] = useState<PublicProfile[]>(initialItems);
  const [total, setTotal] = useState(initialTotal);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const showMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const data = await fetchProfileDirectory(PROFILE_DIRECTORY_PAGE_SIZE, items.length);
      setTotal(data.total);
      setItems((prev) => {
        // Claims landing between pages shift offsets — dedupe by address so a
        // profile can never appear twice after "Show more".
        const seen = new Set(prev.map((p) => p.address.toLowerCase()));
        return [...prev, ...data.items.filter((p) => !seen.has(p.address.toLowerCase()))];
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load more profiles");
    } finally {
      setLoadingMore(false);
    }
  };

  if (items.length === 0) {
    return (
      <p className="py-4 text-center text-[11px] text-muted-foreground">
        No profiles claimed yet — connect a wallet above and be the first.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((profile) => {
          const claimedAgo = claimedAgoLabel(profile.claimedAt);
          const bio = bioPreview(profile.bio);
          return (
            // Anchors can't nest, so the card is a div: the profile Link
            // stretches over it via an ::after overlay, and the social-icon
            // anchors sit above that overlay (relative z-10) so both work.
            <div
              key={profile.address}
              className="relative flex flex-col rounded border border-border bg-card/60 p-3 transition-colors duration-150 hover:border-foreground/25 hover:bg-primary/[0.06]"
            >
              <Link
                href={`/explorer/address/${profile.address}`}
                title={profile.address}
                className="flex items-start gap-2.5 after:absolute after:inset-0 after:content-['']"
              >
                <ProfileAvatarThumb profile={profile} size={36} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold text-foreground">
                    {profile.displayName}
                  </span>
                  {claimedAgo ? (
                    <span className="block text-[10px] text-muted-foreground/70">{claimedAgo}</span>
                  ) : null}
                  {bio ? (
                    <span className="mt-1 block truncate text-[11px] text-muted-foreground">
                      {bio}
                    </span>
                  ) : null}
                </span>
              </Link>
              {/* Card footer: owner-declared handles, constructed links only. */}
              <ProfileSocialLinks
                links={profile.links}
                size={14}
                className="relative z-10 mt-2 justify-end"
              />
            </div>
          );
        })}
      </div>

      {error ? <p className="text-center text-[11px] text-destructive">{error}</p> : null}

      {items.length < total ? (
        <button
          type="button"
          onClick={() => void showMore()}
          disabled={loadingMore}
          className="mx-auto flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
        >
          {loadingMore ? <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" /> : null}
          Show more
        </button>
      ) : null}
    </div>
  );
}
