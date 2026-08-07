import { SWAP_PANEL } from "@/components/landing/deck-data";

/**
 * Hero panel: the swap route simulator running itself on a CSS loop — the
 * pay amount types out, the three route quotes stagger in, BEST lands on
 * the NestSwap v3 row, then the receive amount and trade details fill and
 * ROUTE SIMULATED gets its check.
 *
 * Choreography lives in globals.css (`deck-swap-*`) on the SAME 11s clock
 * as the other hero demos, but deliberately CURSOR-LESS: this is ambient
 * simulation (the panel is a route sim), so it may overlap the ghost-cursor
 * windows without breaking the one-cursor rule. The rest pose — and the
 * reduced-motion pose — is the fully simulated state.
 *
 * Consistency law: every figure is SWAP_PANEL (500 WRH × 2.4175 =
 * 1,208.75 USDC etc.); the typing/reveal only re-enacts how they arrive.
 */

function SwapPill({
  label,
  value,
  valueClassName = "",
  caret = false,
}: {
  label: string;
  value: string;
  valueClassName?: string;
  caret?: boolean;
}) {
  return (
    <div className="flex items-center justify-between rounded-md border border-border bg-secondary/60 px-2.5 py-1">
      <span className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
        {label}
      </span>
      <span className="flex min-w-0 items-center font-mono text-xs font-medium text-foreground">
        <span
          className={`inline-block overflow-hidden whitespace-nowrap text-left ${valueClassName}`}
        >
          {value}
        </span>
        {caret ? (
          <span className="deck-swap-caret ml-px inline-block h-3 w-px bg-primary" />
        ) : null}
      </span>
    </div>
  );
}

export function SwapDeckDemo() {
  return (
    <div
      aria-hidden
      className="flex min-h-0 flex-1 flex-col justify-between gap-1 p-2"
    >
      <SwapPill
        label={SWAP_PANEL.pay.label}
        value={SWAP_PANEL.pay.value}
        valueClassName="deck-swap-pay-val"
        caret
      />
      <svg className="h-2 w-full px-2">
        <line
          x1="0"
          y1="50%"
          x2="100%"
          y2="50%"
          stroke="hsl(var(--primary))"
          strokeWidth="1.5"
          strokeDasharray="4 4"
          className="motion-safe:animate-[deck-route_1.6s_linear_infinite]"
        />
      </svg>
      <SwapPill
        label={SWAP_PANEL.receive.label}
        value={SWAP_PANEL.receive.value}
        valueClassName="deck-swap-recv-val"
      />
      <div className="mt-0.5 space-y-1">
        {SWAP_PANEL.routes.map((r, i) => (
          <div
            key={r.label}
            className={`deck-swap-r${i + 1} flex items-center justify-between rounded border px-2 py-[3px] font-mono text-[10px] ${
              r.best
                ? "deck-swap-best-row border-primary/40 bg-primary/5 text-foreground"
                : "border-transparent text-muted-foreground"
            }`}
          >
            <span className="truncate">{r.label}</span>
            <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
              {r.value}
              {r.best && (
                <span className="deck-swap-best font-semibold text-primary">
                  BEST
                </span>
              )}
            </span>
          </div>
        ))}
      </div>
      <div className="space-y-1 border-t border-border pt-1">
        {SWAP_PANEL.details.map((d, i) => (
          <div
            key={d.label}
            className={`deck-swap-d${i + 1} flex items-center justify-between font-mono text-[10px] text-muted-foreground`}
          >
            <span>{d.label}</span>
            <span
              className={
                d.value === "✓"
                  ? "deck-swap-check inline-block text-[hsl(var(--success))]"
                  : "tabular-nums text-foreground/80"
              }
            >
              {d.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
