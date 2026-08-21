"use client";

/**
 * LaunchSpotlight — the expanding spotlight strip (owner-requested, 2026-08-21).
 *
 * A row of tall panels: the ACTIVE panel spreads wide and shows the full
 * launch identity (name, price, mcap, graduation, pad provenance) while the
 * rest compress to image slivers with a vertical ticker label. The spotlight
 * auto-advances every few seconds; the mouse steals it instantly on hover and
 * the rotation holds while the pointer (or keyboard focus) is anywhere inside.
 * Rotation also pauses while the tab is hidden.
 *
 * Aurora conformance: width is animated via flex-grow (no transforms, no
 * glow); hover emphasis stays border-sharpen; `motion-reduce` drops the
 * transition so panels snap instead of slide; every color rides tokens.
 * Panels are real links — a click goes to the pair page, same as LaunchCard.
 */

import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Launch } from "@/lib/types";
import type { TokenImgInfo } from "@/lib/token-image-cache";
import {
  formatTimeAgo,
  formatUsdCompact,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import { GradientBar, LaunchpadChip } from "./LaunchCard";
import {
  formatEth,
  graduationProgress,
  launchAssetId,
  launchDisplayName,
  launchHref,
  launchImageUrl,
  launchMcapUsd,
  launchPriceUsd,
  statusLabel,
  statusTone,
} from "./launch-helpers";

const ADVANCE_MS = 4500;

interface SpotlightItem {
  launch: Launch;
  pad?: { name: string; dead?: boolean } | null;
}

export function LaunchSpotlight({
  items,
  images,
}: {
  items: SpotlightItem[];
  images: Record<string, TokenImgInfo>;
}) {
  const [active, setActive] = useState(0);
  const [held, setHeld] = useState(false);
  const count = items.length;

  // Auto-advance — held while the pointer/focus is inside, or the tab hidden.
  useEffect(() => {
    if (count <= 1) return;
    const id = setInterval(() => {
      if (!held && !document.hidden) setActive((a) => (a + 1) % count);
    }, ADVANCE_MS);
    return () => clearInterval(id);
  }, [count, held]);

  // A pad-filter change can shrink the list under the cursor.
  useEffect(() => {
    if (active >= count && count > 0) setActive(0);
  }, [active, count]);

  if (count === 0) return null;

  return (
    <div
      role="region"
      aria-roledescription="carousel"
      aria-label="Hottest launches spotlight"
      className="flex h-[220px] gap-2 sm:h-[260px] lg:h-[280px]"
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocusCapture={() => setHeld(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
      }}
    >
      {items.map((item, i) => (
        <SpotlightPanel
          key={launchAssetId(item.launch) ?? i}
          item={item}
          images={images}
          rank={i + 1}
          active={i === active}
          onActivate={() => setActive(i)}
        />
      ))}
    </div>
  );
}

function SpotlightPanel({
  item,
  images,
  rank,
  active,
  onActivate,
}: {
  item: SpotlightItem;
  images: Record<string, TokenImgInfo>;
  rank: number;
  active: boolean;
  onActivate: () => void;
}) {
  const { launch, pad } = item;
  const name = launchDisplayName(launch);
  const assetId = launchAssetId(launch);
  const img = launchImageUrl(launch) ?? (assetId ? images[assetId]?.image ?? null : null);
  const [imgErr, setImgErr] = useState(false);
  const price = launchPriceUsd(launch);
  const mcap = launchMcapUsd(launch);
  const progress = graduationProgress(launch);
  const nativePool = toFiniteNumber(launch.native_token_quantity);
  const createdMs = launch.created_at ? Date.parse(String(launch.created_at)) : NaN;
  const toneClass = statusTone(launch.sale_status);

  return (
    <Link
      href={launchHref(launch)}
      aria-current={active || undefined}
      aria-label={`${name} — rank ${rank}`}
      onPointerEnter={onActivate}
      onFocus={onActivate}
      className="group relative min-w-0 overflow-hidden rounded-lg border border-border bg-card transition-all duration-500 ease-out hover:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
      style={{ flexGrow: active ? 5 : 1, flexBasis: 0 }}
    >
      {/* Image ground — cover, with the letter-avatar identity fallback. */}
      {img && !imgErr ? (
        <Image
          src={img}
          alt=""
          fill
          unoptimized
          sizes="(max-width: 640px) 60vw, 40vw"
          className="object-cover"
          onError={() => setImgErr(true)}
        />
      ) : (
        <div
          className="absolute inset-0 flex items-center justify-center bg-token-accent/15"
          style={{ "--token-accent": tokenAccentTriple(name) } as CSSProperties}
        >
          <span className="text-token-accent text-4xl font-bold">{tokenAvatarLetter(name)}</span>
        </div>
      )}
      {/* Scrim — heavier when active so the overlay text sits on quiet ground. */}
      <div
        className={`absolute inset-0 bg-gradient-to-t transition-opacity duration-500 motion-reduce:transition-none ${
          active
            ? "from-background/90 via-background/35 to-background/10 opacity-100"
            : "from-background/80 via-background/20 to-transparent opacity-90"
        }`}
      />

      {/* Rank chip — the LaunchCard grammar, always visible. */}
      <span className="num absolute left-1.5 top-1.5 z-10 flex h-5 min-w-5 items-center justify-center rounded-full bg-background/70 px-1 text-[10px] font-bold text-foreground">
        {rank}
      </span>

      {/* Compressed state: vertical ticker along the panel's foot. */}
      <span
        aria-hidden
        className={`absolute bottom-2 left-1/2 -translate-x-1/2 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-foreground/80 transition-opacity duration-300 motion-reduce:transition-none [writing-mode:vertical-rl] rotate-180 ${
          active ? "opacity-0" : "opacity-100"
        }`}
      >
        {name.slice(0, 12)}
      </span>

      {/* Expanded overlay — fades in after the panel has room for it. */}
      <div
        className={`absolute inset-x-0 bottom-0 z-10 flex flex-col gap-1.5 p-3 transition-opacity duration-300 motion-reduce:transition-none ${
          active ? "opacity-100 delay-150" : "pointer-events-none opacity-0"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-bold text-foreground">${name}</span>
          <span
            className={`shrink-0 rounded px-1.5 py-px font-mono text-[8px] font-semibold uppercase leading-tight ${toneClass}`}
          >
            {statusLabel(launch.sale_status)}
          </span>
          {pad ? <LaunchpadChip name={pad.name} dead={pad.dead} /> : null}
        </div>
        <div className="flex items-center gap-4">
          <span className="flex flex-col">
            <span className="font-mono text-[7px] uppercase tracking-wider text-muted-foreground">Price</span>
            <span className="num text-[11px] font-semibold text-foreground">
              {price != null ? formatUsdCompact(price) : "—"}
            </span>
          </span>
          <span className="flex flex-col">
            <span className="font-mono text-[7px] uppercase tracking-wider text-muted-foreground">Mkt Cap</span>
            <span className="num text-[11px] font-semibold text-foreground">
              {mcap != null ? formatUsdCompact(mcap) : "—"}
            </span>
          </span>
          {nativePool != null && (
            <span className="flex flex-col">
              <span className="font-mono text-[7px] uppercase tracking-wider text-muted-foreground">In pool</span>
              <span className="num text-[11px] font-semibold text-foreground">{formatEth(nativePool)} ETH</span>
            </span>
          )}
          {Number.isFinite(createdMs) && (
            <span className="ml-auto flex flex-col text-right">
              <span className="font-mono text-[7px] uppercase tracking-wider text-muted-foreground">Age</span>
              <span className="num text-[11px] text-muted-foreground">{formatTimeAgo(createdMs)}</span>
            </span>
          )}
        </div>
        {progress != null && (
          <div className="flex items-center gap-2">
            <GradientBar percent={progress} height={5} />
            <span
              className={`num shrink-0 text-[10px] font-semibold ${
                progress >= 80 ? "text-gold" : "text-muted-foreground"
              }`}
            >
              {Math.round(progress)}%
            </span>
          </div>
        )}
      </div>
    </Link>
  );
}
