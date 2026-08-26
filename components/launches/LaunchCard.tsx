"use client";

/**
 * Shared launch organs (docs/AURORA.md — MARKETS grammar): the launchpad
 * LaunchCard plus its satellites (TokenImg fallback, graduation GradientBar,
 * overview StatCard, LaunchpadChip). Hoisted from app/launchpads — the
 * reference version — so home's NewLaunchesSection and trending's graduation
 * strip render the exact same card instead of drifting copies (the home copy
 * carried a pre-Aurora hover glow + scale; that variant is gone).
 *
 * Card grammar, preserved: whole-card link, border-sharpen-only hover (no
 * transforms, no glow), rank badge chip, square image hero with letter-avatar
 * fallback on the token identity var, bottom scrim, status pill in the
 * launches/PairTable vocabulary (live speaks heat, graduated speaks
 * positive), overlay $NAME + mono deployer, gold graduation bar, mono
 * Price/MktCap grid, ETH-in-pool + age footer. One new element: a small
 * launchpad provenance chip (dead pads muted), kept clear of the rank badge
 * and status pill.
 */

import { useState } from "react";
import type { CSSProperties } from "react";
import Image from "next/image";
import type { Launch } from "@/lib/types";
import type { TokenImgInfo } from "@/lib/token-image-cache";
import {
  formatTimeAgo,
  formatUsdCompact,
  toFiniteNumber,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import {
  deployerChip,
  formatEth,
  graduationProgress,
  launchAssetId,
  launchDeployerHistory,
  launchDisplayName,
  launchHref,
  launchImageUrl,
  launchMcapUsd,
  launchPriceUsd,
  launchReceiptChip,
  statusLabel,
  statusTone,
} from "./launch-helpers";

/* ─── Token image with letter-avatar fallback ─── */
export function TokenImg({ name, url, size = 40 }: { name: string; url?: string | null; size?: number }) {
  const [err, setErr] = useState(false);
  const letter = tokenAvatarLetter(name);
  if (url && !err) {
    return (
      <Image
        src={url} alt={name} width={size} height={size} unoptimized
        className="rounded-full object-cover shrink-0"
        style={{ width: size, height: size }}
        onError={() => setErr(true)}
      />
    );
  }
  // Market object: round, tinted by the clamped per-token identity var.
  return (
    <span
      className="inline-flex items-center justify-center rounded-full bg-token-accent/20 font-bold text-token-accent shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.35, "--token-accent": tokenAccentTriple(name) } as CSSProperties}
    >
      {letter}
    </span>
  );
}

/* ─── Graduation progress bar — gold is the moonshot register ─── */
export function GradientBar({ percent, height = 6 }: { percent: number; height?: number }) {
  const c = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full overflow-hidden rounded-full bg-muted/60" style={{ height }}>
      <div
        className="h-full rounded-full transition-all duration-700"
        style={{
          width: `${c}%`,
          background: c >= 80
            ? "linear-gradient(90deg, hsl(var(--gold)), hsl(var(--heat)))"
            : c >= 40
              ? "linear-gradient(90deg, hsl(var(--gold) / 0.7), hsl(var(--gold)))"
              : "linear-gradient(90deg, hsl(var(--gold) / 0.3), hsl(var(--gold) / 0.6))",
        }}
      />
    </div>
  );
}

/* ─── Stat card for overview widgets ─── */
export function StatCard({
  label, value, sub, accent,
}: {
  label: string; value: string; sub?: string; accent?: "positive" | "gold" | "muted";
}) {
  const valueColor =
    accent === "positive" ? "text-positive-text"
      : accent === "gold" ? "text-gold"
        : accent === "muted" ? "text-muted-foreground/60"
          : "text-foreground";
  return (
    <div className="flex items-center gap-2 rounded border border-border bg-card px-2.5 py-1.5">
      <div className="min-w-0">
        <div className="truncate font-mono text-[7px] font-medium uppercase leading-none tracking-[0.1em] text-muted-foreground/60">{label}</div>
        <div className={`num mt-0.5 text-sm font-bold leading-tight ${valueColor}`}>{value}</div>
      </div>
      {sub && <div className="num whitespace-nowrap text-[8px] text-muted-foreground/50">{sub}</div>}
    </div>
  );
}

/* ─── Launchpad provenance chip — token vocabulary only; dead pads muted ─── */
export type PadChip = { name: string; dead?: boolean };

export function LaunchpadChip({ name, dead }: PadChip) {
  return (
    <span
      className={`inline-flex max-w-full shrink-0 items-center truncate rounded border px-1 py-px font-mono text-[8px] font-semibold uppercase leading-none tracking-[0.08em] ${
        dead
          ? "border-border/50 bg-muted/20 text-muted-foreground/50"
          : "border-border/80 bg-muted/40 text-muted-foreground"
      }`}
      title={dead ? `${name} — this launchpad is no longer active` : `Launched on ${name}`}
    >
      {name}
    </span>
  );
}

/* ─── Deployer track-record chip — outcomes vocabulary, AutoChip grammar ───
 * Collapsed count leads the face, tier only picks the tone, full criteria in
 * the title so the read is never a black box. Rendered from a precomputed
 * deployerChip() result so card surfaces evaluate the history exactly once.
 * No nested link (cards are whole-card <a>s); the deployer address is already
 * beside it wherever this renders. */
export function DeployerChip({ chip }: { chip: NonNullable<ReturnType<typeof deployerChip>> }) {
  const tone =
    chip.tone === "heat"
      ? "border-heat/40 bg-heat/[0.08] text-heat"
      : chip.tone === "positive"
        ? "border-positive/40 bg-positive/[0.08] text-positive-text"
        : "border-border/80 bg-muted/40 text-muted-foreground";
  return (
    <span
      className={`inline-flex max-w-full shrink-0 items-center truncate rounded border px-1 py-px font-mono text-[8px] font-semibold uppercase leading-none tracking-[0.08em] ${tone}`}
      title={chip.title}
    >
      {chip.label}
    </span>
  );
}

/* ─── Detection receipt — how fast our own indexer saw this launch ───
 * A measured number with its method in the tooltip; absent when unproven. */
export function ReceiptChip({ chip }: { chip: NonNullable<ReturnType<typeof launchReceiptChip>> }) {
  return (
    <span
      className="inline-flex max-w-full shrink-0 items-center truncate rounded border border-border/60 bg-muted/30 px-1 py-px font-mono text-[8px] font-medium uppercase leading-none tracking-[0.08em] text-muted-foreground/80"
      title={chip.title}
    >
      {chip.label}
    </span>
  );
}

/* ─── Featured card (image-rich launchpad style) ─── */
export function LaunchCard({
  launch, images, rank, pad, highlighted = false,
}: {
  launch: Launch;
  images: Record<string, TokenImgInfo>;
  rank: number;
  /** Optional launchpad provenance chip; omit to render today's card exactly. */
  pad?: PadChip | null;
  /** Focus treatment — the fan's gold focus border (owner ruling 2026-08-26:
   * the home strip walks its cards left→right at the fan's cadence, and a
   * hovered card takes the same highlight). No transform, no glow. */
  highlighted?: boolean;
}) {
  const name = launchDisplayName(launch);
  const assetId = launchAssetId(launch);
  const img = launchImageUrl(launch) ?? (assetId ? images[assetId]?.image ?? null : null);
  const progress = graduationProgress(launch);
  const nativePool = toFiniteNumber(launch.native_token_quantity);
  const href = launchHref(launch);
  const external = href.startsWith("http");
  const age = formatTimeAgo(launch.created_at ?? launch.updated_at, { minUnit: "m", maxUnit: "mo", invalid: "" });
  const owner = launch.sale_owner;
  const shortOwner = owner ? (owner.length > 20 ? owner.slice(0, 8) + ".." + owner.slice(-4) : owner) : null;
  const dChip = deployerChip(launchDeployerHistory(launch));
  const rChip = launchReceiptChip(launch);

  let priceUsd = launchPriceUsd(launch);
  if (priceUsd == null || priceUsd === 0) {
    priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
  }
  if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
  const mcap = launchMcapUsd(launch);

  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={`group relative flex flex-col overflow-hidden rounded-lg border bg-card transition-colors duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        highlighted ? "border-gold/70" : "border-border hover:border-foreground/25"
      }`}
    >
      {/* Rank badge */}
      <div className="num absolute left-1.5 top-1.5 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-background/70 text-[8px] font-bold text-foreground/70">
        {rank}
      </div>
      {/* Token image hero — image fills the card */}
      <div className="relative aspect-[1/1] w-full overflow-hidden bg-background/40">
        {img ? (
          <Image
            src={img} alt={name} fill unoptimized
            className="object-cover"
            onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={name} url={null} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-background/80 via-background/10 to-transparent" />
        {/* Status pill */}
        <div className="absolute right-1.5 top-1.5">
          <span className={`rounded-full px-1 py-[1px] text-[7px] font-semibold ${statusTone(launch.sale_status)}`}>
            {statusLabel(launch.sale_status)}
          </span>
        </div>
        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          <div className="truncate text-[11px] font-bold text-foreground transition-colors group-hover:text-primary">${name}</div>
          {shortOwner && (
            <div className="num truncate text-[7px] text-muted-foreground/70">by {shortOwner}</div>
          )}
        </div>
      </div>
      {/* Bottom data section */}
      <div className="space-y-0.5 px-1.5 py-1">
        {/* Provenance row — pad chip + deployer track record, clear of rank badge + status pill */}
        {(pad?.name || dChip || rChip) && (
          <div className="flex flex-wrap gap-1">
            {pad?.name && <LaunchpadChip name={pad.name} dead={pad.dead} />}
            {dChip && <DeployerChip chip={dChip} />}
            {rChip && <ReceiptChip chip={rChip} />}
          </div>
        )}
        {/* Progress */}
        {progress !== null && (
          <div>
            <div className="flex items-center justify-between">
              <span className="font-mono text-[7px] uppercase tracking-[0.1em] text-muted-foreground/50">Progress</span>
              <span className={`num text-[9px] font-semibold ${progress >= 80 ? "text-gold" : "text-foreground/80"}`}>
                {progress.toFixed(1)}%
              </span>
            </div>
            <GradientBar percent={progress} height={3} />
          </div>
        )}
        {/* Stats row */}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">Price</div>
            <div className="num text-[9px] font-medium text-foreground/90">{formatUsdCompact(priceUsd)}</div>
          </div>
          <div className="text-right">
            <div className="font-mono text-[6px] uppercase tracking-[0.1em] text-muted-foreground/40">Mkt Cap</div>
            <div className="num text-[9px] font-medium text-foreground/90">{formatUsdCompact(mcap)}</div>
          </div>
        </div>
        {(nativePool != null || age) && (
          <div className="num flex justify-between text-[7px] text-muted-foreground/50">
            <span>{nativePool != null ? `${formatEth(nativePool)} ETH` : ""}</span>
            <span>{age}</span>
          </div>
        )}
      </div>
    </a>
  );
}
