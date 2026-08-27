"use client";

import { EM_DASH, formatUsdCompactMicro } from "@/lib/format";
import type { PulseSplit } from "@/lib/portfolio/dashboard";

function donutSlicePath(
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  startDeg: number,
  endDeg: number,
): string {
  const toRad = (d: number) => ((d - 90) * Math.PI) / 180;
  const large = endDeg - startDeg > 180 ? 1 : 0;
  const x0 = cx + rOuter * Math.cos(toRad(startDeg));
  const y0 = cy + rOuter * Math.sin(toRad(startDeg));
  const x1 = cx + rOuter * Math.cos(toRad(endDeg));
  const y1 = cy + rOuter * Math.sin(toRad(endDeg));
  const x2 = cx + rInner * Math.cos(toRad(endDeg));
  const y2 = cy + rInner * Math.sin(toRad(endDeg));
  const x3 = cx + rInner * Math.cos(toRad(startDeg));
  const y3 = cy + rInner * Math.sin(toRad(startDeg));
  return [
    `M ${x0} ${y0}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${x1} ${y1}`,
    `L ${x2} ${y2}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${x3} ${y3}`,
    "Z",
  ].join(" ");
}

/**
 * Pulse Check: how the valued nest splits between tokens and NFT est. value.
 * SVG arcs on the themeable chart registers; when nothing is valued the ring
 * stays empty with an em-dash center — no invented share.
 */
export function PulseDonut({ pulse, size = 132 }: { pulse: PulseSplit; size?: number }) {
  const pad = 2;
  const rOuter = size / 2 - pad;
  const rInner = rOuter * 0.62;
  const cx = size / 2;
  const cy = size / 2;
  const total = pulse.tokensUsd + pulse.nftUsd;

  const segments =
    pulse.tokensShare === null
      ? []
      : [
          { label: "Tokens", value: pulse.tokensUsd, color: "hsl(var(--chart-1))" },
          { label: "NFTs (est.)", value: pulse.nftUsd, color: "hsl(var(--chart-2))" },
        ].filter((s) => s.value > 0);

  const gapDeg = segments.length > 1 ? 2.2 : 0;
  const usable = 360 - gapDeg * segments.length;
  let cursor = 0;
  const slices = segments.map((s) => {
    const sweep = total > 0 ? (s.value / total) * usable : 0;
    const start = cursor;
    const end = cursor + Math.max(sweep, 0.01);
    cursor = end + gapDeg;
    return { ...s, start, end };
  });

  return (
    <div className="flex items-center gap-5">
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="overflow-visible">
          <circle
            cx={cx}
            cy={cy}
            r={(rOuter + rInner) / 2}
            fill="none"
            stroke="hsl(var(--border) / 0.35)"
            strokeWidth={rOuter - rInner}
          />
          {slices.map((s) => (
            <path
              key={s.label}
              d={donutSlicePath(cx, cy, rOuter, rInner, s.start, s.end)}
              fill={s.color}
              style={{ opacity: 0.92 }}
            />
          ))}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span className="terminal-title text-[9px]">Nest</span>
          <span className="num text-[14px] font-bold text-foreground leading-tight">
            {total > 0 ? formatUsdCompactMicro(total) : EM_DASH}
          </span>
        </div>
      </div>
      <div className="min-w-0 space-y-2">
        {segments.length === 0 ? (
          <p className="text-[11px] text-muted-foreground/50">Nothing valued yet.</p>
        ) : (
          segments.map((s) => (
            <div key={s.label} className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: s.color }} />
              <span className="text-[12px] font-medium text-foreground/90">{s.label}</span>
              <span className="num text-[11px] text-muted-foreground/60">
                {formatUsdCompactMicro(s.value)}
              </span>
              <span className="num text-[11px] font-semibold text-foreground/80">
                {total > 0 ? `${((s.value / total) * 100).toFixed(1)}%` : EM_DASH}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
