"use client";

import { useEffect, useState, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Launch } from "@/lib/types";
import {
  formatUsdCompact,
  toFiniteNumber,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { useTokenImages } from "@/lib/token-image-cache";

/* ─── Helpers (shared with LaunchesClient) ─── */

function launchDisplayName(launch: Launch): string {
  const typ = launch.selling_token_type;
  if (typ && typ !== "none" && typ !== "null") return typ;
  const col = launch.selling_token_collection;
  if (col && col !== "none" && col !== "null") {
    if (/^0x[a-fA-F0-9]{40}$/.test(col)) return col.slice(0, 6) + "…" + col.slice(-4);
    return col;
  }
  return "Unknown";
}

function launchAssetId(launch: Launch): string | null {
  const token = (launch as { token_address?: string }).token_address;
  if (token && /^0x[a-fA-F0-9]{40}$/.test(token)) return token;
  const col = launch.selling_token_collection;
  if (col && /^0x[a-fA-F0-9]{40}$/.test(col)) return col;
  return null;
}

function launchHref(launch: Launch): string {
  const pair = (launch as { pair_href?: string }).pair_href;
  if (pair) return pair;
  const pool = (launch as { pool_address?: string }).pool_address ?? launch.vault_address;
  if (pool) return `/pair/${pool}`;
  const pad = (launch as { launchpad_url?: string }).launchpad_url;
  return pad || "https://fun.noxa.fi/rh";
}

function graduationTarget(launch: Launch): number {
  const t = toFiniteNumber((launch as { graduation_target?: number }).graduation_target);
  return t != null && t > 0 ? t : 4.2;
}

function graduationProgress(launch: Launch): number | null {
  const cached = toFiniteNumber(
    (launch as { graduation_progress?: number }).graduation_progress
  );
  if (cached != null) return cached;
  if (launch.sale_status?.toLowerCase() === "finished") return 100;
  const currentPool = toFiniteNumber(launch.native_token_quantity);
  if (currentPool == null) return null;
  return Math.max(0, Math.min(100, (currentPool / graduationTarget(launch)) * 100));
}

function launchPriceUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { price_usd?: number }).price_usd);
}

function launchMcapUsd(launch: Launch): number | null {
  return toFiniteNumber((launch as { market_cap_usd?: number }).market_cap_usd);
}

function launchImageUrl(launch: Launch): string | null {
  const u = (launch as { image_url?: string | null }).image_url;
  return u ?? null;
}

function statusLabel(s: string | null | undefined): string {
  if (!s) return "—";
  const l = s.toLowerCase();
  if (l === "ongoing") return "Live";
  if (l === "finished") return "Graduated";
  return s;
}

/* ─── Token image fallback ─── */
function TokenImg({ name, size = 64 }: { name: string; size?: number }) {
  const letter = tokenAvatarLetter(name);
  const hue = tokenAvatarHue(name);
  return (
    <span
      className="inline-flex items-center justify-center rounded-full font-bold shrink-0"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.35,
        backgroundColor: `hsl(${hue} 25% 18%)`,
        color: `hsl(${hue} 40% 65%)`,
      }}
    >
      {letter}
    </span>
  );
}

/* ─── Gradient progress bar ─── */
function GradientBar({ percent, height = 4 }: { percent: number; height?: number }) {
  const c = Math.max(0, Math.min(100, percent));
  return (
    <div className="w-full rounded-full overflow-hidden bg-foreground/10" style={{ height }}>
      {/* Graduation heat speaks the gold→heat tokens (on midnight-amber these
          resolve to the strip's old hand-tuned amber ramp; on light themes
          they auto-darken with the seed instead of washing out). */}
      <div
        className="h-full rounded-full transition-all duration-700"
        style={{
          width: `${c}%`,
          background:
            c >= 80
              ? "linear-gradient(90deg, hsl(var(--gold)), hsl(var(--heat)))"
              : c >= 40
                ? "linear-gradient(90deg, hsl(var(--gold) / 0.7), hsl(var(--gold)))"
                : "linear-gradient(90deg, hsl(var(--gold) / 0.3), hsl(var(--gold) / 0.6))",
        }}
      />
    </div>
  );
}

/* ─── Launch Card (New Pairs style) ─── */
function LaunchCard({
  launch,
  images,
  rank,
}: {
  launch: Launch;
  images: Record<string, { image?: string | null; price_usd?: number | null }>;
  rank: number;
}) {
  const name = launchDisplayName(launch);
  const assetId = launchAssetId(launch);
  const img = launchImageUrl(launch) ?? (assetId ? images[assetId]?.image ?? null : null);
  const progress = graduationProgress(launch);
  const href = launchHref(launch);
  const external = href.startsWith("http");
  const owner = launch.sale_owner;
  const shortOwner = owner
    ? owner.length > 20
      ? owner.slice(0, 8) + ".." + owner.slice(-4)
      : owner
    : null;

  let priceUsd = launchPriceUsd(launch);
  if (priceUsd == null || priceUsd === 0) {
    priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
  }
  if (priceUsd != null && !Number.isFinite(priceUsd)) priceUsd = null;
  const mcap = launchMcapUsd(launch);

  return (
    <Link
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className="group relative flex flex-col rounded-xl overflow-hidden border border-border/60 hover:border-primary/60 bg-gradient-to-b from-foreground/[0.03] to-transparent transition-all duration-200 hover:scale-[1.03] hover:brightness-110 hover:bg-foreground/[0.06]"
      style={{ transition: "all 0.2s, box-shadow 0.2s" }}
      onMouseEnter={(e) => {
        e.currentTarget.style.boxShadow =
          "0 0 20px 4px hsl(var(--primary) / 0.3), 0 0 40px 8px hsl(var(--primary) / 0.15)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.boxShadow = "none";
      }}
    >
      {/* Rank readout rides the image on its own solid L2 ground (theme-true
          in both polarities — a literal black/white pairing is not). */}
      <div className="absolute top-1.5 left-1.5 z-10 h-4 w-4 flex items-center justify-center rounded-full bg-popover/85 text-[8px] font-bold text-muted-foreground">
        {rank}
      </div>
      {/* Token image hero */}
      <div className="relative w-full aspect-[1/1] bg-black/20 overflow-hidden">
        {img ? (
          <Image
            src={img}
            alt={name}
            fill
            unoptimized
            className="object-cover"
            onError={(e) => {
              (e.target as HTMLImageElement).style.display = "none";
            }}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <TokenImg name={name} size={64} />
          </div>
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />
        {/* Status pill — the launches/PairTable vocabulary (live bonding
            speaks heat, graduated speaks positive), nested on a solid L2
            ground so the tint composes on a themed surface, not raw imagery. */}
        <div className="absolute top-1.5 right-1.5 overflow-hidden rounded-full bg-popover/85">
          <span
            className={`block text-[7px] font-semibold px-1 py-[1px] rounded-full ${
              launch.sale_status?.toLowerCase() === "ongoing"
                ? "bg-heat/[0.12] text-heat"
                : launch.sale_status?.toLowerCase() === "finished"
                  ? "bg-positive/[0.12] text-positive-text"
                  : "bg-muted/40 text-muted-foreground"
            }`}
          >
            {statusLabel(launch.sale_status)}
          </span>
        </div>
        {/* Bottom overlay info */}
        <div className="absolute bottom-0 left-0 right-0 px-2 pb-1.5 pt-5">
          {/* Scrim-anchored white ink (see HotPairsSection) — hover recolor
              dropped so a light theme's dark primary never sinks into it. */}
          <div className="text-[11px] font-bold text-white transition-colors truncate">
            ${name}
          </div>
          {shortOwner && (
            <div className="text-[7px] text-white/35 truncate">by {shortOwner}</div>
          )}
        </div>
      </div>
      {/* Bottom data section */}
      <div className="px-1.5 py-1 space-y-0.5">
        {progress !== null && (
          <div>
            <div className="flex justify-between items-center">
              <span className="text-[7px] text-muted-foreground/50 uppercase tracking-wider">
                Progress
              </span>
              {/* ≥80: full-ink emphasis only — the bar right below carries the
                  gold/heat blaze, and a fixed amber ink can't clear 4.5:1 on
                  light canvases. */}
              <span
                className={`text-[9px] font-semibold tabular-nums ${
                  progress >= 80 ? "text-foreground" : "text-foreground/80"
                }`}
              >
                {progress.toFixed(1)}%
              </span>
            </div>
            <GradientBar percent={progress} height={3} />
          </div>
        )}
        <div className="grid grid-cols-2 gap-x-1.5">
          <div>
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
              Price
            </div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">
              {formatUsdCompact(priceUsd)}
            </div>
          </div>
          <div className="text-right">
            <div className="text-[6px] text-muted-foreground/40 uppercase tracking-wider">
              Mkt Cap
            </div>
            <div className="text-[9px] font-medium tabular-nums text-foreground/90">
              {formatUsdCompact(Number.isFinite(mcap ?? NaN) ? mcap : null)}
            </div>
          </div>
        </div>
      </div>
    </Link>
  );
}

/* ─── Main section for home page ─── */
export function NewLaunchesSection() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/launches")
      .then(async (r) => {
        if (!r.ok) return [];
        const data = await r.json();
        if (Array.isArray(data)) return data;
        return (data.launches ?? []) as Launch[];
      })
      .then((list) => setLaunches(list))
      .catch(() => setLaunches([]))
      .finally(() => setLoading(false));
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
          <h2 className="terminal-title">New Pairs</h2>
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
        <h2 className="terminal-title">New Pairs</h2>
        <span className="font-mono text-[10px] text-muted-foreground/60">
          closest to graduating
        </span>
        <a
          href="https://fun.noxa.fi/rh"
          target="_blank"
          rel="noopener noreferrer"
          className="terminal-title rounded transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          NOXA Fun
        </a>
        <Link
          href="/launches"
          className="terminal-title ml-auto rounded transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          View all →
        </Link>
      </div>
      <div className="flex min-w-0 gap-2 overflow-x-auto py-6 -my-5 px-2 -mx-2 scrollbar-none">
        {hotLaunches.slice(0, 12).map((launch, i) => (
          <div
            key={(launch as { token_address?: string }).token_address ?? launch.vault_address ?? i}
            className="flex-shrink-0 w-[100px] sm:w-[110px]"
          >
            <LaunchCard
              launch={launch}
              images={images}
              rank={i + 1}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
