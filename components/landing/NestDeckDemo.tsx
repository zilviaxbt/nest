import type { CSSProperties, ReactNode } from "react";
import { LockOpen, Maximize2, MousePointer2, Plus, RotateCcw } from "lucide-react";
import {
  NEST_DEMO_CANDLES,
  SCREENER_ROWS,
  type ScreenerRow,
} from "@/components/landing/deck-data";

/**
 * Hero panel: a miniature /my-nest multi-chart desk re-enacting arrange mode
 * on a CSS loop — drag the HENS chart to the top of its column, pull the WRH
 * chart's SE handle to grow it, click Reset view. All choreography lives in
 * globals.css (`deck-nest-*`, one shared 11s timeline). The four position
 * slots are content-neutral: drag (right-bottom, gets dragged up), riser
 * (right-top, reflows down), grow (left-top, gets resized), shift
 * (bottom-left, pushed below the fold while grow is tall).
 *
 * Widget geometry here is layout A and doubles as the reduced-motion pose —
 * the keyframes repeat these numbers, so move both together.
 *
 * Consistency law: prices/deltas/volumes are SCREENER_ROWS rows, candle
 * series are NEST_DEMO_CANDLES (net direction matches each printed delta).
 */

const BY_TICKER = new Map(SCREENER_ROWS.map((r) => [r.ticker, r]));
const WRH = BY_TICKER.get("WRH")!;
const NST = BY_TICKER.get("NST")!;
const HENS = BY_TICKER.get("HENS")!;
const OVO = BY_TICKER.get("OVO")!;

function ToolbarChip({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-[3px] font-mono text-[7px] uppercase tracking-widest ${className}`}
    >
      {children}
    </span>
  );
}

function MiniChartWidget({
  row,
  className,
  style,
}: {
  row: ScreenerRow;
  className: string;
  style: CSSProperties;
}) {
  const candles = NEST_DEMO_CANDLES[row.ticker]!;
  const up = row.dir !== "down";
  return (
    <div
      className={`deck-nest-w absolute flex flex-col overflow-hidden rounded-md border border-border bg-card ${className}`}
      style={style}
    >
      <div className="flex h-[15px] shrink-0 items-center justify-between gap-1 border-b border-border/80 px-1.5">
        <span className="truncate font-mono text-[8px] uppercase tracking-widest text-muted-foreground">
          CHART — {row.ticker}/USDC
        </span>
        <Maximize2 className="h-1.5 w-1.5 shrink-0 text-muted-foreground/70" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col p-1.5">
        <div className="flex items-baseline gap-1.5 font-mono">
          <span className="text-[10px] font-semibold text-foreground">
            {row.price}
          </span>
          <span
            className={`text-[8px] ${
              up ? "text-[hsl(var(--success))]" : "text-[hsl(var(--destructive))]"
            }`}
          >
            {row.delta}
          </span>
          <span className="ml-auto hidden truncate text-[7px] uppercase tracking-widest text-muted-foreground min-[560px]:block">
            1D · VOL {row.vol}
          </span>
        </div>
        <svg
          viewBox="0 0 100 32"
          preserveAspectRatio="none"
          className="mt-1 min-h-0 w-full flex-1"
        >
          {candles.map(([open, close, high, low], i) => {
            // Symmetric series padding: 12 candles at 7.5 units, centers
            // 8.75…91.25, so the outermost bodies keep ~7 units of margin
            // and never crowd the widget border.
            const x = 8.75 + i * 7.5;
            const rise = close < open; // y grows downward
            const color = rise ? "hsl(var(--success))" : "hsl(var(--destructive))";
            return (
              <g key={x}>
                <line
                  x1={x}
                  y1={high}
                  x2={x}
                  y2={low}
                  stroke={color}
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
                <rect
                  x={x - 1.5}
                  y={Math.min(open, close)}
                  width={3}
                  height={Math.max(Math.abs(close - open), 0.6)}
                  fill={color}
                />
              </g>
            );
          })}
        </svg>
      </div>
      {/* SE resize handle, as arrange mode draws it */}
      <span className="absolute bottom-[3px] right-[3px] h-[6px] w-[6px] border-b-2 border-r-2 border-primary/85" />
    </div>
  );
}

export function NestDeckDemo() {
  return (
    <div
      aria-hidden
      className="relative flex min-h-[300px] flex-1 flex-col px-2.5 pb-2.5 pt-1"
    >
      {/* Mini My Nest toolbar, frozen in arrange mode */}
      <div className="flex h-[26px] shrink-0 items-center justify-between gap-2 px-0.5">
        <div className="min-w-0">
          <p className="text-[10px] font-bold leading-none text-foreground">
            My Nest
          </p>
          <p className="mt-[3px] hidden truncate font-mono text-[7px] uppercase leading-none tracking-widest text-muted-foreground min-[480px]:block">
            Arrange mode — drag to move · drag an edge to resize
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ToolbarChip className="hidden border-border text-muted-foreground min-[400px]:inline-flex">
            <Plus className="h-2 w-2" />
            Add chart
          </ToolbarChip>
          <ToolbarChip className="deck-nest-reset border-border text-muted-foreground">
            <RotateCcw className="h-2 w-2" />
            Reset view
          </ToolbarChip>
          <ToolbarChip className="border-primary/50 bg-primary/10 text-primary">
            <LockOpen className="h-2 w-2" />
            Layout unlocked
          </ToolbarChip>
        </div>
      </div>

      {/* The board — widget geometry is layout A; keyframes repeat it.
          The inset (body px-2.5 + mt-1.5) leaves room for the gold arrange
          outlines, which paint 4px outside each widget's box. */}
      <div className="deck-nest-board relative mt-1.5 min-h-0 flex-1">
        <div className="deck-nest-ph pointer-events-none absolute z-[5] rounded-md" />

        <MiniChartWidget
          row={WRH}
          className="deck-nest-grow"
          style={{ left: "0%", top: "0%", width: "60%", height: "55%", zIndex: 10 }}
        />
        <MiniChartWidget
          row={NST}
          className="deck-nest-riser"
          style={{ left: "62%", top: "0%", width: "38%", height: "32%", zIndex: 12 }}
        />
        <MiniChartWidget
          row={HENS}
          className="deck-nest-drag"
          style={{ left: "62%", top: "34%", width: "38%", height: "64%", zIndex: 10 }}
        />
        <MiniChartWidget
          row={OVO}
          className="deck-nest-shift"
          style={{ left: "0%", top: "57%", width: "60%", height: "41%", zIndex: 10 }}
        />
      </div>

      <MousePointer2
        className="deck-nest-cursor pointer-events-none absolute z-50 h-3.5 w-3.5 fill-foreground stroke-background drop-shadow-[0_2px_6px_rgba(0,0,0,0.6)]"
        strokeWidth={1.5}
      />
    </div>
  );
}
