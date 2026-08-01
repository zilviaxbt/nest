"use client";

import { useEffect, useState } from "react";

import { profileMonogram } from "@/lib/explorer/profile-display";
import type { PublicProfile } from "@/lib/profile/types";

/**
 * Tiny round avatar for identity rows (chat senders, friend lists, directory
 * cards, explorer chips): the claimed NFT image when it loads, a display-name
 * monogram otherwise. Same fallback idiom as the explorer's ProfileBadge,
 * sized to sit inline in dense lists. Always aria-hidden — every call site
 * renders the display name as visible text right next to it.
 */
export function ProfileAvatarThumb({
  profile,
  size,
  className,
}: {
  profile: Pick<PublicProfile, "displayName" | "avatar">;
  size: number;
  className?: string;
}) {
  const url = profile.avatar?.imageUrl ?? null;
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [url]);

  if (url && !broken) {
    return (
      // Avatar sources are arbitrary tokenURI hosts — plain <img>, like ProfileBadge.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={url}
        alt=""
        aria-hidden
        width={size}
        height={size}
        onError={() => setBroken(true)}
        className={`inline-block shrink-0 rounded-full border border-border object-cover ${className ?? ""}`}
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={`inline-flex shrink-0 items-center justify-center rounded-full border border-border bg-primary/10 font-bold leading-none text-primary ${className ?? ""}`}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.4)) }}
    >
      {profileMonogram(profile.displayName)}
    </span>
  );
}
