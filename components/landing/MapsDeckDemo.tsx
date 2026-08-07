import type { CSSProperties } from "react";
import { MousePointer2 } from "lucide-react";
import {
  MAP_EDGES,
  MAP_NODES,
  MAPS_CHIP,
  MAPS_DEMO_DEPLOYER,
  MAPS_DEMO_EXPANSION,
} from "@/components/landing/deck-data";

/**
 * Hero panel: the Nest Maps HENS cluster re-enacting the real product's
 * Expand flow on a CSS loop — the ghost cursor selects the deployer, a mini
 * NodeDetails card pops (address · Deployer chip · Share/Tx stats · action
 * row), Expand is clicked, and four more linked wallets bloom out of the
 * deployer along drawing edges.
 *
 * All choreography lives in globals.css (`deck-maps-*`) and runs on the
 * SAME 11s clock as the My Nest demo (`deck-nest-*`) with disjoint active
 * windows, so only one panel's cursor is ever alive. The loop's rest pose
 * is the EXPANDED cluster (ring + card visible) — that is also what
 * reduced-motion users see.
 *
 * Consistency law: the chip stays the census ("14 linked wallets · 31% of
 * supply"); the card's Share echoes it in NodeDetails' two-decimal format.
 */

const DEPLOYER = { cx: 150, cy: 48 };

function CardStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded bg-muted/30 px-1 py-[2px]">
      <p className="text-[6px] leading-tight text-muted-foreground">{label}</p>
      <p className="font-mono text-[8px] font-medium leading-tight text-foreground">
        {value}
      </p>
    </div>
  );
}

function CardAction({
  className = "",
  children,
}: {
  className?: string;
  children: string;
}) {
  return (
    <span
      className={`rounded border border-border bg-background/60 px-1.5 py-[2px] text-[7px] font-medium leading-none text-foreground ${className}`}
    >
      {children}
    </span>
  );
}

export function MapsDeckDemo() {
  const breathe = "motion-safe:animate-[deck-breathe_4s_ease-in-out_infinite]";
  return (
    <div aria-hidden className="relative min-h-[120px] flex-1 p-2">
      <svg viewBox="0 0 300 96" className="h-full w-full">
        {MAP_EDGES.map(([x1, y1, x2, y2]) => (
          <line
            key={`${x1}-${y1}-${x2}-${y2}`}
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke="hsl(var(--border))"
            strokeWidth="1"
          />
        ))}

        {/* Expansion edges — undrawn while collapsed, drawn in on Expand */}
        {MAPS_DEMO_EXPANSION.map((n) => {
          const len = Math.hypot(n.cx - DEPLOYER.cx, n.cy - DEPLOYER.cy);
          return (
            <line
              key={`x-${n.cx}-${n.cy}`}
              x1={DEPLOYER.cx}
              y1={DEPLOYER.cy}
              x2={n.cx}
              y2={n.cy}
              stroke="hsl(var(--border))"
              strokeWidth="1"
              strokeDasharray={len}
              strokeDashoffset={0}
              className="deck-maps-edge"
              style={{ "--len": String(len) } as CSSProperties}
            />
          );
        })}

        {MAP_NODES.map((n) => {
          const style: CSSProperties | undefined = n.breathe
            ? {
                transformBox: "fill-box",
                transformOrigin: "center",
                animationDelay: n.breatheDelay,
              }
            : undefined;
          return (
            <circle
              key={`${n.cx}-${n.cy}`}
              cx={n.cx}
              cy={n.cy}
              r={n.r}
              fill={
                n.deployer ? "hsl(var(--primary)/0.18)" : "hsl(var(--primary)/0.10)"
              }
              stroke={
                n.deployer ? "hsl(var(--primary)/0.7)" : "hsl(var(--primary)/0.45)"
              }
              strokeWidth="1"
              className={n.breathe ? breathe : undefined}
              style={style}
            />
          );
        })}

        {/* Selection ring around the deployer */}
        <circle
          cx={DEPLOYER.cx}
          cy={DEPLOYER.cy}
          r={21}
          fill="none"
          stroke="hsl(var(--primary)/0.8)"
          strokeWidth="1.5"
          className="deck-maps-ring"
        />

        {/* Expansion wallets — bloom out of the deployer, staggered */}
        {MAPS_DEMO_EXPANSION.map((n, i) => (
          <circle
            key={`n-${n.cx}-${n.cy}`}
            cx={n.cx}
            cy={n.cy}
            r={n.r}
            fill="hsl(var(--primary)/0.10)"
            stroke="hsl(var(--primary)/0.45)"
            strokeWidth="1"
            className={`deck-maps-node deck-maps-n${i + 1}`}
            style={
              {
                "--dx": `${DEPLOYER.cx - n.cx}px`,
                "--dy": `${DEPLOYER.cy - n.cy}px`,
              } as CSSProperties
            }
          />
        ))}
      </svg>

      {/* Mini NodeDetails card, docked top-right */}
      <div className="deck-maps-card absolute right-[2%] top-[6%] z-20 w-[168px] max-w-[38%] rounded-md border border-border/60 bg-background/85 p-1.5">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-mono text-[9px] font-semibold text-foreground">
            {MAPS_DEMO_DEPLOYER.shortAddr}
          </span>
          <span className="shrink-0 rounded bg-primary/10 px-1 py-[1px] text-[7px] font-medium leading-none text-primary">
            {MAPS_DEMO_DEPLOYER.label}
          </span>
        </div>
        <div className="mt-1 grid grid-cols-2 gap-1">
          <CardStat label="Share" value={MAPS_DEMO_DEPLOYER.share} />
          <CardStat label="Tx Count" value={MAPS_DEMO_DEPLOYER.txCount} />
        </div>
        <div className="mt-1 flex gap-1">
          <CardAction className="deck-maps-expand">Expand</CardAction>
          <CardAction>Copy</CardAction>
          <CardAction>Explorer</CardAction>
        </div>
      </div>

      <span className="absolute bottom-2 left-2 rounded bg-primary/10 px-2 py-0.5 font-mono text-[10px] text-primary">
        {MAPS_CHIP}
      </span>

      <MousePointer2
        className="deck-maps-cursor pointer-events-none absolute z-30 h-3.5 w-3.5 fill-foreground stroke-background drop-shadow-[0_2px_6px_rgba(0,0,0,0.6)]"
        strokeWidth={1.5}
      />
    </div>
  );
}
