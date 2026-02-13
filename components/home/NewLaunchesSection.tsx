"use client";

import { useEffect, useState, useMemo } from "react";
import Image from "next/image";
import Link from "next/link";
import type { Launch } from "@/lib/types";
import { useTokenImages } from "@/lib/token-image-cache";

type LaunchMeta = {
  source: string;
  tableAvailable: boolean;
  tableEmpty: boolean;
  error?: string;
};

function toNum(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? null : n;
}

function launchDisplayName(launch: Launch): string {
  const typ = launch.selling_token_type;
  if (typ && typ !== "none" && typ !== "null") return typ;
  const col = launch.selling_token_collection;
  if (col && col !== "none" && col !== "null") return col;
  return "Unknown";
}

function launchAssetId(launch: Launch): string | null {
  const parts = [
    launch.selling_token_collection,
    launch.selling_token_category,
    launch.selling_token_type,
    launch.selling_token_additional_key,
  ];
  if (!parts[0]) return null;
  return parts.join("/");
}

/** Build pump.gala.com link for a launch */
function pumpUrl(launch: Launch): string {
  const type = launch.selling_token_type;
  const key = launch.selling_token_additional_key;
  if (type && key) {
    return `https://pump.gala.com/token/${encodeURIComponent(type)}`;
  }
  return "https://pump.gala.com";
}

/** Calculate graduation progress: sold / max_supply */
function graduationProgress(launch: Launch): number | null {
  const maxSupply = toNum(launch.max_supply);
  const remaining = toNum(launch.selling_token_quantity);
  if (maxSupply == null || maxSupply <= 0 || remaining == null) return null;
  const sold = maxSupply - remaining;
  return Math.max(0, Math.min(100, (sold / maxSupply) * 100));
}

/** Estimate price from bonding curve in GALA units */
function bondingCurvePrice(launch: Launch): number | null {
  const base = toNum(launch.base_price);
  const exp = toNum(launch.exponent_factor);
  const maxSupply = toNum(launch.max_supply);
  const remaining = toNum(launch.selling_token_quantity);
  if (base == null || exp == null || maxSupply == null || remaining == null) return null;
  if (base <= 0) return null;
  const sold = maxSupply - remaining;
  if (sold <= 0) return base;
  return base * Math.exp(exp * sold);
}

function statusLabel(status: string | null | undefined): string {
  if (!status) return "";
  const s = status.toLowerCase();
  if (s === "ongoing") return "Live";
  if (s === "finished") return "Graduated";
  return status;
}

function statusStyle(status: string | null | undefined): { bg: string; text: string } {
  if (!status) return { bg: "bg-white/5", text: "text-muted-foreground" };
  const s = status.toLowerCase();
  if (s === "ongoing" || s === "active" || s === "live")
    return { bg: "bg-emerald-500/10", text: "text-emerald-400" };
  if (s === "finished" || s === "completed" || s === "ended")
    return { bg: "bg-white/5", text: "text-muted-foreground/60" };
  if (s === "upcoming")
    return { bg: "bg-amber-500/10", text: "text-amber-400" };
  return { bg: "bg-white/5", text: "text-muted-foreground" };
}

/* ─── Circular progress ring around token icon (small variant) ─── */
function LaunchAvatar({
  name,
  imageUrl,
  progress,
}: {
  name: string;
  imageUrl?: string | null;
  progress: number | null;
}) {
  const [err, setErr] = useState(false);
  const letter = (name.slice(0, 1) || "?").toUpperCase();
  const hue = (name.charCodeAt(0) * 17) % 360;
  const pct = progress ?? 0;
  const r = 15;
  const stroke = 2;
  const size = 36;
  const center = size / 2;
  const circumference = 2 * Math.PI * r;
  const offset = circumference - (pct / 100) * circumference;

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg className="absolute inset-0" width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={center} cy={center} r={r} fill="none" stroke="currentColor" className="text-white/[0.06]" strokeWidth={stroke} />
        <circle
          cx={center} cy={center} r={r} fill="none"
          stroke="url(#ring-grad-sm)" strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={circumference} strokeDashoffset={offset}
          transform={`rotate(-90 ${center} ${center})`}
          className="transition-all duration-700"
        />
        <defs>
          <linearGradient id="ring-grad-sm" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="hsl(45 96% 55%)" stopOpacity="0.7" />
            <stop offset="100%" stopColor="hsl(35 90% 50%)" stopOpacity="0.5" />
          </linearGradient>
        </defs>
      </svg>
      <div className="absolute inset-0 flex items-center justify-center">
        {imageUrl && !err ? (
          <Image
            src={imageUrl}
            alt={name}
            width={26}
            height={26}
            className="h-[26px] w-[26px] rounded-full object-cover"
            onError={() => setErr(true)}
            unoptimized
          />
        ) : (
          <span
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-full text-[9px] font-bold"
            style={{ backgroundColor: `hsl(${hue} 25% 18%)`, color: `hsl(${hue} 40% 65%)` }}
          >
            {letter}
          </span>
        )}
      </div>
    </div>
  );
}

export function NewLaunchesSection() {
  const [launches, setLaunches] = useState<Launch[]>([]);
  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<LaunchMeta | null>(null);

  useEffect(() => {
    fetch("/api/launches")
      .then(async (r) => {
        if (!r.ok) return { launches: [] as Launch[], meta: null };
        const data = await r.json();
        if (Array.isArray(data)) return { launches: data, meta: null };
        return {
          launches: (data.launches ?? []) as Launch[],
          meta: data._meta ?? null,
        };
      })
      .then(({ launches: list, meta: m }) => {
        setLaunches(list);
        if (list.length === 0) {
          fetch("/api/launches?diagnostic=1")
            .then((r) => (r.ok ? r.json() : { _meta: null }))
            .then((d: { _meta?: LaunchMeta | null }) => setMeta(d._meta ?? null))
            .catch(() => setMeta(null));
        } else {
          setMeta(null);
        }
      })
      .catch(() => setLaunches([]))
      .finally(() => setLoading(false));
  }, []);

  // Shared global token image cache — includes GALA for bonding curve conversion
  const launchAssetIds = useMemo(() => {
    const ids = launches.map((l) => launchAssetId(l)).filter((id): id is string => id !== null);
    ids.push("GALA/Unit/none/none");
    return ids;
  }, [launches]);
  const images = useTokenImages(launchAssetIds);
  const galaPriceUsd = images["GALA/Unit/none/none"]?.price_usd ?? null;

  // Sort launches for each section
  const recentLaunches = [...launches].sort((a, b) => {
    const da = a.created_at ? new Date(a.created_at).getTime() : 0;
    const db = b.created_at ? new Date(b.created_at).getTime() : 0;
    return db - da; // newest first
  });

  const hotLaunches = [...launches]
    .filter((l) => {
      const s = l.sale_status?.toLowerCase();
      return s === "ongoing" || s === "active" || s === "live";
    })
    .sort((a, b) => {
      const pa = graduationProgress(a) ?? 0;
      const pb = graduationProgress(b) ?? 0;
      return pb - pa; // closest to graduating first
    });

  const renderStrip = (items: Launch[]) => (
    <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-none">
      {items.slice(0, 12).map((launch, i) => {
        const name = launchDisplayName(launch);
        const assetId = launchAssetId(launch);
        const img = assetId ? images[assetId]?.image ?? null : null;
        const progress = graduationProgress(launch);
        const href = pumpUrl(launch);
        const sLabel = statusLabel(launch.sale_status);
        const sStyle = statusStyle(launch.sale_status);

        return (
          <a
            key={`${name}-${i}`}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="group flex-shrink-0 flex items-center gap-2 rounded-lg px-2.5 py-2 min-w-[170px] max-w-[210px] transition-all duration-200 bg-white/[0.025] hover:bg-white/[0.055] border border-white/[0.04] hover:border-primary/20"
          >
            <LaunchAvatar name={name} imageUrl={img} progress={progress} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 mb-0.5">
                <span className="text-[11px] font-semibold text-foreground/90 truncate group-hover:text-primary transition-colors">
                  ${name}
                </span>
                {sLabel && (
                  <span className={`shrink-0 text-[8px] font-medium px-1 py-[1px] rounded-full ${sStyle.bg} ${sStyle.text}`}>
                    {sLabel}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {progress !== null && (
                  <span className="text-[10px] tabular-nums text-muted-foreground/50">
                    {progress.toFixed(1)}%
                  </span>
                )}
                {(() => {
                  let priceUsd = assetId ? images[assetId]?.price_usd ?? null : null;
                  if ((priceUsd == null || priceUsd === 0) && galaPriceUsd != null) {
                    const curvePrice = bondingCurvePrice(launch);
                    if (curvePrice != null && curvePrice > 0) {
                      priceUsd = curvePrice * galaPriceUsd;
                    }
                  }
                  const maxSupply = toNum(launch.max_supply);
                  if (priceUsd != null && priceUsd > 0 && maxSupply != null && maxSupply > 0) {
                    const mcap = priceUsd * maxSupply;
                    const fmt = mcap >= 1e6 ? "$" + (mcap / 1e6).toFixed(2) + "M"
                      : mcap >= 1e3 ? "$" + (mcap / 1e3).toFixed(1) + "K"
                      : "$" + mcap.toFixed(0);
                    return <span className="text-[9px] tabular-nums text-muted-foreground/40">MC {fmt}</span>;
                  }
                  return null;
                })()}
              </div>
            </div>
          </a>
        );
      })}
    </div>
  );

  const loadingSkeleton = (
    <div className="flex gap-2">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="h-14 w-44 animate-pulse rounded-lg bg-white/[0.03]" />
      ))}
    </div>
  );

  const emptyState = (
    <div className="rounded-lg bg-white/[0.03] px-3 py-2 text-[10px] text-muted-foreground space-y-1">
      <p className="font-medium text-foreground/80">No launchpad tokens found</p>
      {meta && !meta.tableAvailable && meta.error && (
        <p>Launchpad unavailable: {meta.error.slice(0, 120)}</p>
      )}
      {meta && meta.tableAvailable && meta.tableEmpty && (
        <p><code className="bg-muted px-1 rounded text-[9px]">dim_gc_launchpad</code> is empty.</p>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Recent Launches */}
      <section>
        <div className="flex items-center gap-3 mb-2">
          <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">Newest Launches</h2>
          <a
            href="https://pump.gala.com"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-primary hover:underline"
          >
            pump.gala.com
          </a>
          <Link href="/launches" className="text-[10px] text-muted-foreground hover:text-foreground transition-colors">
            View all →
          </Link>
        </div>
        {loading ? loadingSkeleton : launches.length === 0 ? emptyState : renderStrip(recentLaunches)}
      </section>

      {/* Hot Launches */}
      {!loading && hotLaunches.length > 0 && (
        <section>
          <div className="flex items-center gap-3 mb-2">
            <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider">Hottest Launches</h2>
            <span className="text-[10px] text-muted-foreground/50">Closest to graduating</span>
            <Link href="/launches" className="text-[10px] text-muted-foreground hover:text-foreground transition-colors">
              View all →
            </Link>
          </div>
          {renderStrip(hotLaunches)}
        </section>
      )}
    </div>
  );
}
