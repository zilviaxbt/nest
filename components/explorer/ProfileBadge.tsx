"use client";

import { useEffect, useState } from "react";
import { BadgeCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import type { PublicProfile } from "@/lib/profile/types";
import { profileMonogram } from "@/lib/explorer/profile-display";
import { ProfileSocialLinks } from "@/components/social/ProfileSocialLinks";

/**
 * Social identity block for claimed wallets on the explorer (AddressHero's
 * Profile card): NFT avatar (or monogram), display name, verified-owner badge
 * and the bio. All content is validated + sanitized server-side at claim time
 * (length caps, control chars stripped) and rendered strictly as text here.
 */
export function ProfileBadge({ profile, className }: { profile: PublicProfile; className?: string }) {
  return (
    <div className={cn("flex items-start gap-3", className)}>
      <ProfileAvatar profile={profile} size={44} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="min-w-0 truncate text-base font-semibold leading-tight text-foreground">
            {profile.displayName}
          </p>
          <VerifiedOwnerBadge />
        </div>
        {/* Owner-declared handles — links constructed from the handle, never user URLs. */}
        <ProfileSocialLinks links={profile.links} className="mt-1" />
        {profile.bio && (
          <p className="mt-1 line-clamp-3 break-words text-xs leading-relaxed text-muted-foreground">
            {profile.bio}
          </p>
        )}
      </div>
    </div>
  );
}

/** "Verified owner" chip — UI-state success voice; the title explains what verified means here. */
export function VerifiedOwnerBadge() {
  return (
    <span
      title="Verified owner: this profile was claimed with a message cryptographically signed by this wallet's private key."
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-success/30 bg-success/10 px-1.5 font-mono text-[10px] text-success"
    >
      <BadgeCheck className="h-3 w-3" />
      Verified owner
    </span>
  );
}

/**
 * Round avatar: the claimed NFT image when it loads, otherwise a monogram of
 * the display name. Same fallback idiom as /social's ProfileEditor.
 */
function ProfileAvatar({ profile, size }: { profile: PublicProfile; size: number }) {
  const [broken, setBroken] = useState(false);
  const url = profile.avatar?.imageUrl ?? null;
  useEffect(() => setBroken(false), [url]);

  if (url && !broken) {
    return (
      // Avatar sources are arbitrary tokenURI hosts — plain <img>, like /social.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={url}
        alt={`${profile.displayName} avatar`}
        width={size}
        height={size}
        onError={() => setBroken(true)}
        className="shrink-0 rounded-full border border-border object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <div
      aria-hidden
      className="flex shrink-0 items-center justify-center rounded-full border border-border bg-primary/10 text-sm font-bold text-primary"
      style={{ width: size, height: size }}
    >
      {profileMonogram(profile.displayName)}
    </div>
  );
}
