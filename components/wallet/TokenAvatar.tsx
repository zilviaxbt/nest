"use client";

import { useState, type CSSProperties } from "react";
import { tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";

/**
 * Wallet-surface avatar that can NEVER render as a torn-image glyph: a broken
 * URL (dead IPFS gateway, 404 logo — the owner's 2026-08-29 screenshot) flips
 * to the deterministic letter badge instead of the browser's alt-text
 * wreckage. One component for movers, positions, and anything else on the
 * dashboard, so the fallback look stays identical everywhere.
 */
export function TokenAvatar({
  symbol,
  image,
  size = 24,
}: {
  symbol: string;
  image: string | null;
  size?: number;
}) {
  const [broken, setBroken] = useState(false);
  if (image && !broken) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={image}
        alt=""
        width={size}
        height={size}
        className="rounded-full shrink-0"
        loading="lazy"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-full font-bold"
      style={
        {
          width: size,
          height: size,
          fontSize: Math.max(9, Math.round(size * 0.38)),
          "--token-accent": tokenAccentTriple(symbol),
          backgroundColor: "hsl(var(--token-accent) / 0.18)",
          color: "hsl(var(--token-accent))",
        } as CSSProperties
      }
      aria-hidden
    >
      {tokenAvatarLetter(symbol)}
    </span>
  );
}
