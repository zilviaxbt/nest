"use client";

import { useId, useMemo, useState } from "react";
import type { DefiPoolDto } from "@/blockchain/interfaces/indexer-port";
import { formatFeePercent } from "@/lib/liquidity/constants";

function formatUsd(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  if (n >= 1) return "$" + n.toFixed(2);
  return "$" + n.toPrecision(3);
}

function formatPrice(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "—";
  if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (n >= 1) return n.toFixed(4);
  if (n >= 0.0001) return n.toFixed(6);
  return n.toExponential(2);
}

function formatAmt(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "0";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(2) + "K";
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

/** Stylized Uniswap-like liquidity / constant-product preview from pool reserves. */
export function PoolLiquidityChart({
  pool,
  amount0,
  amount1,
}: {
  pool: DefiPoolDto;
  /** Optional deposit amounts (pool token0/token1 order) for share preview. */
  amount0?: string;
  amount1?: string;
}) {
  const gid = useId().replace(/:/g, "");
  const [hoverX, setHoverX] = useState<number | null>(null);

  const model = useMemo(() => {
    const r0 = Math.max(pool.reserve0, 0);
    const r1 = Math.max(pool.reserve1, 0);
    const price = r0 > 0 ? r1 / r0 : 0; // token1 per token0
    const invPrice = r1 > 0 ? r0 / r1 : 0;

    const dep0 = Number(amount0);
    const dep1 = Number(amount1);
    const hasDeposit =
      Number.isFinite(dep0) &&
      Number.isFinite(dep1) &&
      dep0 > 0 &&
      dep1 > 0;
    // Rough share of pool by geometric mean of reserve ratios (V2-style).
    let sharePct = 0;
    if (hasDeposit && r0 > 0 && r1 > 0) {
      sharePct = Math.min(
        100,
        Math.sqrt((dep0 * dep1) / (r0 * r1)) * 100
      );
    }

    // Log-scaled reserve prominence for the composition bar.
    const log0 = Math.log10(r0 + 1);
    const log1 = Math.log10(r1 + 1);
    const sumLog = log0 + log1 || 1;
    const pct0 = (log0 / sumLog) * 100;
    const pct1 = 100 - pct0;

    return {
      price,
      invPrice,
      sharePct,
      hasDeposit,
      pct0,
      pct1,
      r0,
      r1,
    };
  }, [pool, amount0, amount1]);

  // Chart geometry
  const W = 640;
  const H = 180;
  const padL = 8;
  const padR = 8;
  const padT = 28;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const curve = useMemo(() => {
    // Build a soft “liquidity around price” histogram (Uniswap vibe).
    // Full-range → wide shoulders; peak near mid (current price).
    const bars = 48;
    const pts: { x: number; h: number }[] = [];
    for (let i = 0; i < bars; i++) {
      const t = i / (bars - 1); // 0..1
      // Distance from center (current price at 0.5)
      const d = Math.abs(t - 0.5);
      let height: number;
      if (pool.version === "v3") {
        // Full-range: relatively flat with gentle center emphasis
        height = 0.55 + 0.35 * Math.exp(-Math.pow(d * 3.2, 2));
      } else {
        // V2: more concentrated near spot (constant-product depth feel)
        height = 0.22 + 0.78 * Math.exp(-Math.pow(d * 4.5, 2));
      }
      // Deposit share lifts the whole band slightly
      if (model.hasDeposit) {
        height = Math.min(1, height + model.sharePct / 220);
      }
      pts.push({
        x: padL + t * plotW,
        h: height,
      });
    }
    return pts;
  }, [pool.version, model.hasDeposit, model.sharePct, plotW]);

  const barW = plotW / curve.length - 1.5;
  const priceX = padL + 0.5 * plotW;

  const hoverIdx =
    hoverX == null
      ? null
      : Math.max(
          0,
          Math.min(
            curve.length - 1,
            Math.round(((hoverX - padL) / plotW) * (curve.length - 1))
          )
        );

  // Price labels along x: 0.5x, 1x, 2x relative to spot
  const priceLabels = [
    { t: 0.15, label: `0.5×` },
    { t: 0.5, label: "Current" },
    { t: 0.85, label: `2×` },
  ];

  return (
    <div className="rounded-[24px] border border-border/40 bg-muted/20 overflow-hidden">
      <div className="flex items-start justify-between gap-3 px-4 sm:px-5 pt-4 pb-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold">
            {pool.version === "v3" ? "Full-range liquidity" : "Pool depth"}
          </div>
          <div className="text-[12px] text-muted-foreground truncate">
            1 {pool.token0} = {formatPrice(model.price)} {pool.token1}
            <span className="mx-1.5 opacity-40">·</span>
            {pool.version} {formatFeePercent(pool.fee)}
          </div>
        </div>
        {model.hasDeposit ? (
          <div className="text-right shrink-0">
            <div className="text-[11px] text-muted-foreground">Your share</div>
            <div className="text-[14px] font-semibold tabular-nums">
              ~{model.sharePct < 0.01 ? "<0.01" : model.sharePct.toFixed(2)}%
            </div>
          </div>
        ) : null}
      </div>

      <div className="px-2 sm:px-3">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-[160px] sm:h-[180px]"
          role="img"
          aria-label={`Liquidity distribution for ${pool.token0}/${pool.token1}`}
          onMouseLeave={() => setHoverX(null)}
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const x = ((e.clientX - rect.left) / rect.width) * W;
            setHoverX(x);
          }}
        >
          <defs>
            <linearGradient id={`fill-${gid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.55" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.08" />
            </linearGradient>
            <linearGradient id={`bar-${gid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.85" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.25" />
            </linearGradient>
          </defs>

          {/* Baseline */}
          <line
            x1={padL}
            y1={padT + plotH}
            x2={padL + plotW}
            y2={padT + plotH}
            stroke="currentColor"
            strokeOpacity="0.12"
            strokeWidth="1"
          />

          {/* Bars */}
          <g className="text-foreground">
            {curve.map((p, i) => {
              const bh = p.h * plotH;
              const y = padT + plotH - bh;
              const active = hoverIdx === i;
              return (
                <rect
                  key={i}
                  x={p.x - barW / 2}
                  y={y}
                  width={Math.max(barW, 2)}
                  height={bh}
                  rx={2}
                  fill={`url(#bar-${gid})`}
                  opacity={active ? 1 : 0.72}
                />
              );
            })}
          </g>

          {/* Soft area under curve for depth */}
          <path
            d={
              `M ${curve[0].x} ${padT + plotH} ` +
              curve
                .map((p) => `L ${p.x} ${padT + plotH - p.h * plotH}`)
                .join(" ") +
              ` L ${curve[curve.length - 1].x} ${padT + plotH} Z`
            }
            fill={`url(#fill-${gid})`}
            className="text-foreground"
            opacity={0.35}
          />

          {/* Current price marker */}
          <line
            x1={priceX}
            y1={padT - 6}
            x2={priceX}
            y2={padT + plotH + 4}
            stroke="currentColor"
            strokeOpacity="0.9"
            strokeWidth="1.5"
            strokeDasharray="4 3"
            className="text-foreground"
          />
          <circle
            cx={priceX}
            cy={padT + 4}
            r={3.5}
            className="fill-foreground"
          />

          {/* X labels */}
          {priceLabels.map((l) => (
            <text
              key={l.t}
              x={padL + l.t * plotW}
              y={H - 8}
              textAnchor="middle"
              className="fill-muted-foreground"
              fontSize="11"
              fontWeight={l.t === 0.5 ? 600 : 400}
            >
              {l.label}
            </text>
          ))}

          {/* Hover readout */}
          {hoverIdx != null && (
            <g>
              <text
                x={curve[hoverIdx].x}
                y={padT - 10}
                textAnchor="middle"
                className="fill-foreground"
                fontSize="11"
                fontWeight="600"
              >
                {pool.version === "v3" ? "In range" : "Depth"}
              </text>
            </g>
          )}
        </svg>
      </div>

      {/* Composition */}
      <div className="px-4 sm:px-5 pb-2">
        <div className="flex h-2 rounded-full overflow-hidden bg-muted/50">
          <div
            className="bg-foreground/70 transition-all duration-500"
            style={{ width: `${model.pct0}%` }}
          />
          <div
            className="bg-foreground/30 transition-all duration-500"
            style={{ width: `${model.pct1}%` }}
          />
        </div>
        <div className="mt-2 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
          <span className="truncate">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-foreground/70 mr-1.5 align-middle" />
            {pool.token0} {formatAmt(model.r0)}
          </span>
          <span className="truncate text-right">
            {pool.token1} {formatAmt(model.r1)}
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-foreground/30 ml-1.5 align-middle" />
          </span>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-px border-t border-border/40 bg-border/40">
        {[
          { label: "TVL", value: formatUsd(pool.tvl) },
          { label: "24h vol", value: formatUsd(pool.volume24h) },
          {
            label: "Est. APR",
            value:
              pool.apr > 0 && Number.isFinite(pool.apr)
                ? `${pool.apr >= 10 ? pool.apr.toFixed(1) : pool.apr.toFixed(2)}%`
                : "—",
          },
        ].map((s) => (
          <div key={s.label} className="bg-card/80 px-3 py-3 text-center">
            <div className="text-[11px] text-muted-foreground mb-0.5">
              {s.label}
            </div>
            <div className="text-[13px] font-semibold tabular-nums">
              {s.value}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
