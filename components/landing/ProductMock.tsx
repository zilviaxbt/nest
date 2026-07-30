"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

type Slide = {
  id: string;
  status: string;
  eyebrow: string;
  title: string;
  planLabel: string;
  steps: string[];
  body: ReactNode;
};

const SCREENER_ROWS = [
  { sym: "RHETH", name: "Robinhood ETH", chg: "+12.4%", up: true, vol: "$2.1M" },
  { sym: "SOL", name: "Wrapped SOL", chg: "+8.7%", up: true, vol: "$890K" },
  { sym: "USDC", name: "USD Coin", chg: "+0.1%", up: true, vol: "$4.2M" },
  { sym: "PEPE", name: "Pepe", chg: "−4.2%", up: false, vol: "$310K" },
];

const WATCH_ROWS = [
  { sym: "RHETH", note: "Alert at $4,200", chg: "+12.4%", up: true },
  { sym: "NEST", note: "In your Nest", chg: "+6.1%", up: true },
  { sym: "USDC", note: "Idle stables", chg: "+0.0%", up: true },
  { sym: "WBTC", note: "Watching entry", chg: "−1.8%", up: false },
];

const SLIDES: Slide[] = [
  {
    id: "track",
    status: "Live markets",
    eyebrow: "Top movers",
    title: "Screen new pairs, track wallets, trade from one nest.",
    planLabel: "Action plan — review",
    steps: [
      "Watch new launches on Robinhood Chain",
      "Track favorites in your Nest",
      "Swap when you're ready",
    ],
    body: (
      <div className="overflow-hidden rounded-xl border border-border/50 bg-background/60">
        <div className="grid grid-cols-[1fr_auto_auto] gap-2 border-b border-border/40 px-3 py-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          <span>Token</span>
          <span>24h</span>
          <span>Volume</span>
        </div>
        {SCREENER_ROWS.map((row) => (
          <div
            key={row.sym}
            className="grid grid-cols-[1fr_auto_auto] items-center gap-2 border-b border-border/30 px-3 py-2.5 last:border-0"
          >
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-foreground">{row.sym}</p>
              <p className="truncate text-[11px] text-muted-foreground">{row.name}</p>
            </div>
            <span
              className={`text-xs font-semibold tabular-nums ${
                row.up ? "text-[hsl(var(--success))]" : "text-[hsl(var(--destructive))]"
              }`}
            >
              {row.chg}
            </span>
            <span className="w-14 text-right text-xs tabular-nums text-muted-foreground">
              {row.vol}
            </span>
          </div>
        ))}
      </div>
    ),
  },
  {
    id: "visit",
    status: "Watching",
    eyebrow: "Your nest",
    title: "Visit Nest — favorites, alerts, and holdings in one perch.",
    planLabel: "Nest checklist",
    steps: [
      "Star pairs from the screener",
      "Set alerts on the ones that matter",
      "Open My Nest anytime",
    ],
    body: (
      <div className="overflow-hidden rounded-xl border border-border/50 bg-background/60">
        <div className="grid grid-cols-[1fr_auto] gap-2 border-b border-border/40 px-3 py-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          <span>Favorite</span>
          <span>24h</span>
        </div>
        {WATCH_ROWS.map((row) => (
          <div
            key={row.sym}
            className="grid grid-cols-[1fr_auto] items-center gap-2 border-b border-border/30 px-3 py-2.5 last:border-0"
          >
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-foreground">{row.sym}</p>
              <p className="truncate text-[11px] text-muted-foreground">{row.note}</p>
            </div>
            <span
              className={`text-xs font-semibold tabular-nums ${
                row.up ? "text-[hsl(var(--success))]" : "text-[hsl(var(--destructive))]"
              }`}
            >
              {row.chg}
            </span>
          </div>
        ))}
      </div>
    ),
  },
  {
    id: "trade",
    status: "Ready to sign",
    eyebrow: "Trade nest",
    title: "Route a swap from your nest — review, then execute.",
    planLabel: "Swap route — review",
    steps: [
      "Pick RHETH → USDC",
      "Simulate slippage & fees",
      "Sign when it looks right",
    ],
    body: (
      <div className="space-y-2 rounded-xl border border-border/50 bg-background/60 p-3">
        <div className="flex items-center justify-between rounded-lg bg-card/80 px-3 py-2.5">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground">You pay</p>
            <p className="text-sm font-semibold text-foreground">1.25 RHETH</p>
          </div>
          <span className="text-xs font-medium text-primary">Max</span>
        </div>
        <div className="flex justify-center">
          <span className="flex h-7 w-7 items-center justify-center rounded-full border border-border bg-card text-xs text-muted-foreground">
            ↓
          </span>
        </div>
        <div className="flex items-center justify-between rounded-lg bg-card/80 px-3 py-2.5">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-muted-foreground">You receive</p>
            <p className="text-sm font-semibold text-foreground">4,812 USDC</p>
          </div>
          <span className="text-xs text-muted-foreground">≈ $4,812</span>
        </div>
        <div className="flex justify-between px-1 pt-1 text-[11px] text-muted-foreground">
          <span>Slippage 0.5%</span>
          <span className="text-[hsl(var(--success))]">Route OK</span>
        </div>
      </div>
    ),
  },
  {
    id: "build",
    status: "Nest ready",
    eyebrow: "Build nest",
    title: "Lay out your dashboard — charts, swaps, and watchlists together.",
    planLabel: "Getting nested",
    steps: [
      "Drop widgets into My Nest",
      "Pin the pairs you care about",
      "Feather it as you grow",
    ],
    body: (
      <div className="grid grid-cols-2 gap-2">
        {[
          { label: "Chart", sub: "RHETH / USDC", tall: true },
          { label: "Swap", sub: "Quick trade", tall: false },
          { label: "Watchlist", sub: "4 starred", tall: false },
        ].map((card) => (
          <div
            key={card.label}
            className={`rounded-xl border border-border/50 bg-background/60 p-3 ${
              card.tall ? "row-span-2 min-h-[132px]" : "min-h-[60px]"
            }`}
          >
            <p className="text-[10px] font-semibold uppercase tracking-wider text-primary/90">
              {card.label}
            </p>
            <p className="mt-1 text-xs font-medium text-foreground">{card.sub}</p>
            {card.tall && (
              <div className="mt-4 flex h-16 items-end gap-1 px-0.5">
                {[40, 55, 48, 70, 62, 80, 74, 90].map((h, i) => (
                  <span
                    key={i}
                    className="flex-1 rounded-sm bg-primary/35"
                    style={{ height: `${h}%` }}
                  />
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    ),
  },
];

const INTERVAL_MS = 3500;

/**
 * Interactive product window for the marketing hero — auto-demos Nest features.
 */
export function ProductMock() {
  const [index, setIndex] = useState(0);
  const [fade, setFade] = useState(true);
  const indexRef = useRef(0);

  const goTo = useCallback((next: number) => {
    const target = ((next % SLIDES.length) + SLIDES.length) % SLIDES.length;
    if (target === indexRef.current) return;
    setFade(false);
    window.setTimeout(() => {
      indexRef.current = target;
      setIndex(target);
      setFade(true);
    }, 180);
  }, []);

  useEffect(() => {
    const tick = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      goTo(indexRef.current + 1);
    }, INTERVAL_MS);
    return () => window.clearInterval(tick);
  }, [goTo]);

  const slide = SLIDES[index]!;

  return (
    <div className="landing-mock relative w-full max-w-md xl:max-w-lg">
      <div
        aria-hidden
        className="pointer-events-none absolute -inset-8 rounded-[2rem] bg-primary/20 blur-3xl"
      />
      <div className="relative overflow-hidden rounded-2xl border border-border/80 bg-card/90 shadow-2xl shadow-black/40 backdrop-blur-sm">
        <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
          <div className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-red-500/80" />
            <span className="h-2.5 w-2.5 rounded-full bg-amber-400/80" />
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-500/80" />
          </div>
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            {slide.status}
          </span>
        </div>

        <div
          key={slide.id}
          className={`space-y-3 px-4 py-4 transition-opacity duration-300 ease-out ${
            fade ? "opacity-100" : "opacity-0"
          }`}
        >
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-primary/90">
              {slide.eyebrow}
            </p>
            <p className="mt-1 text-sm font-semibold text-foreground">{slide.title}</p>
          </div>

          {slide.body}

          <div className="rounded-xl border border-primary/25 bg-primary/5 px-3 py-2.5">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-primary">
              {slide.planLabel}
            </p>
            <ol className="mt-2 space-y-1.5 text-xs text-muted-foreground">
              {slide.steps.map((step, stepIdx) => (
                <li key={step} className="flex gap-2">
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary/20 text-[10px] font-bold text-primary">
                    {stepIdx + 1}
                  </span>
                  {step}
                </li>
              ))}
            </ol>
          </div>
        </div>

        <div className="flex items-center justify-center gap-2 border-t border-border/50 px-4 py-3">
          {SLIDES.map((s, i) => (
            <button
              key={s.id}
              type="button"
              aria-label={`Show ${s.eyebrow}`}
              aria-current={i === index}
              onClick={() => goTo(i)}
              className={`relative h-1.5 overflow-hidden rounded-full transition-all duration-300 ${
                i === index
                  ? "w-7 bg-primary/25"
                  : "w-1.5 bg-muted-foreground/35 hover:bg-muted-foreground/60"
              }`}
            >
              {i === index && (
                <span
                  key={`progress-${slide.id}-${index}`}
                  className="landing-slide-progress absolute inset-y-0 left-0 rounded-full bg-primary"
                />
              )}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
