import Link from "next/link";
import { NestMark } from "@/components/landing/NestMark";
import {
  formatStatCount,
  type LandingStats,
} from "@/lib/landing/fetch-stats";

const NAV_LINKS = [
  { label: "Screener", href: "/screener" },
  { label: "Swap", href: "/swap" },
  { label: "Maps", href: "/nestmaps" },
  { label: "Explorer", href: "/explorer" },
  { label: "DeFi", href: "/defi" },
  { label: "Social", href: "/social" },
] as const;

const STATIC_TICKER_ITEMS = [
  "BLOCKS ▲ LIVE",
  "NEW-LAUNCH RADAR: ARMED",
  "BRIDGE MONITOR: NOMINAL",
  "ROUTE SIM: READY",
  "ALERTS: ARMED",
];

function tickerItems(live: LandingStats | null): string[] {
  if (!live) return STATIC_TICKER_ITEMS;
  return [
    "BLOCKS ▲ LIVE",
    `PAIRS INDEXED ${formatStatCount(live.pairs)}`,
    `TOKENS TRACKED ${formatStatCount(live.tokens)}`,
    `SWAPS INDEXED ${formatStatCount(live.swaps)}`,
    "NEW-LAUNCH RADAR: ARMED",
    "BRIDGE MONITOR: NOMINAL",
    "ROUTE SIM: READY",
    "ALERTS: ARMED",
  ];
}

function TickerRow({ items }: { items: string[] }) {
  return (
    <div className="flex items-center gap-6 whitespace-nowrap pr-6 font-mono text-xs text-muted-foreground">
      {items.map((item, i) => (
        // Static list: order is identity, so the index is a stable key.
        <span key={i} className="flex items-center gap-6">
          <span>{item}</span>
          <span className="text-primary/70">◆</span>
        </span>
      ))}
    </div>
  );
}

/** Terminal chrome: nav bar + live status ticker. Pure RSC — no JS shipped. */
export function StatusRail({ live }: { live: LandingStats | null }) {
  const items = tickerItems(live);

  return (
    <header className="relative z-20">
      <div className="h-14 border-b border-border bg-background">
        <div className="flex h-full items-center justify-between px-5 lg:px-8">
          <Link href="/" className="flex items-center gap-2.5">
            <span
              aria-hidden
              className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/15 ring-1 ring-primary/40"
            >
              <NestMark className="h-4 w-4 text-primary" />
            </span>
            <span className="text-base font-bold tracking-tight text-foreground">
              Nest
            </span>
            <span className="hidden rounded border border-border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground sm:inline-flex">
              V2 · RH CHAIN + EVM
            </span>
          </Link>

          <nav className="hidden items-center gap-5 text-sm text-muted-foreground md:flex lg:gap-6">
            {NAV_LINKS.map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className="transition-colors hover:text-foreground"
              >
                {l.label}
              </Link>
            ))}
          </nav>

          <Link
            href="/screener"
            className="landing-cta-primary inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-semibold text-primary-foreground"
          >
            Open App
          </Link>
        </div>
      </div>

      <div className="relative flex h-9 items-center overflow-hidden border-b border-border bg-background motion-reduce:overflow-x-auto">
        <p className="sr-only">
          Nest status: live indexing on Robinhood Chain and EVM networks.
          {live &&
            ` ${formatStatCount(live.pairs)} pairs indexed, ${formatStatCount(
              live.tokens,
            )} tokens tracked, ${formatStatCount(live.swaps)} swaps indexed.`}
        </p>
        <input
          type="checkbox"
          id="deck-ticker-pause"
          aria-label="Pause the status ticker"
          className="peer sr-only"
        />
        <div
          aria-hidden
          className="flex w-max motion-safe:animate-[deck-marquee_40s_linear_infinite] peer-checked:[animation-play-state:paused]"
        >
          <TickerRow items={items} />
          <div className="motion-reduce:hidden">
            <TickerRow items={items} />
          </div>
        </div>
        <label
          htmlFor="deck-ticker-pause"
          className="absolute right-0 top-0 z-10 hidden h-full cursor-pointer select-none items-center border-l border-border bg-background pl-3 pr-5 font-mono text-[10px] tracking-widest text-muted-foreground transition-colors hover:text-foreground peer-checked:text-primary peer-focus-visible:ring-2 peer-focus-visible:ring-primary motion-safe:flex lg:pr-8"
        >
          PAUSE
        </label>
      </div>
    </header>
  );
}
