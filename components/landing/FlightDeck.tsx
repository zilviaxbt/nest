import Link from "next/link";
import { SectionKicker } from "@/components/landing/SectionKicker";
import { ALSO_ON_DECK, STATIONS, type Station } from "@/components/landing/deck-data";

function StationGlyph({ glyph }: { glyph: Station["glyph"] }) {
  const shared = {
    "aria-hidden": true,
    className: "h-5 w-5 text-primary",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  switch (glyph) {
    case "screener":
      return (
        <svg {...shared}>
          <path d="M3 20V12" />
          <path d="M10 20V8" />
          <path d="M17 20V4" />
        </svg>
      );
    case "swap":
      return (
        <svg {...shared}>
          <path d="M4 7h12m0 0-3-3m3 3-3 3" />
          <path d="M20 17H8m0 0 3-3m-3 3 3 3" />
        </svg>
      );
    case "explorer":
      return (
        <svg {...shared}>
          <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
          <path d="M12 12v9" />
          <path d="M12 12l8-4.5" />
          <path d="M12 12L4 7.5" />
        </svg>
      );
    case "maps":
      return (
        <svg {...shared}>
          <circle cx="6" cy="7" r="3" />
          <circle cx="17" cy="6" r="2.5" />
          <circle cx="12" cy="16" r="3.5" />
          <path d="M8.6 8.8 10.2 13.2" />
          <path d="M15.9 8 13.9 12.9" />
          <path d="M9 7l5.5-.6" />
        </svg>
      );
    case "nest":
      return (
        <svg {...shared} strokeWidth={2}>
          <ellipse cx="12" cy="10" rx="3" ry="3.5" />
          <path d="M4 14c2 3 5 4.5 8 4.5s6-1.5 8-4.5" />
          <path d="M5.5 16.5c1.5 1.2 3.8 2 6.5 2s5-0.8 6.5-2" />
        </svg>
      );
    case "feed":
      return (
        <svg {...shared}>
          <circle cx="5" cy="19" r="1.5" fill="currentColor" stroke="none" />
          <path d="M5 13a6 6 0 0 1 6 6" />
          <path d="M5 7a12 12 0 0 1 12 12" />
        </svg>
      );
  }
}

/** "03 / STATIONS" — six instrument cards + the long-tail pill line. */
export function FlightDeck() {
  return (
    <section className="mx-auto max-w-6xl px-5 py-20 sm:px-8">
      <SectionKicker num="03" title="STATIONS" />
      <h2 className="mt-3 max-w-2xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
        Endless Instruments. One tab.
      </h2>

      <div className="mt-10 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {STATIONS.map((s) => (
          <Link
            key={s.num}
            href={s.href}
            className="group flex min-h-[180px] flex-col rounded-lg border border-border bg-card p-5 transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <div className="flex items-start justify-between">
              <StationGlyph glyph={s.glyph} />
              <span className="font-mono text-xs text-muted-foreground transition-colors group-hover:text-primary">
                {s.num}
              </span>
            </div>
            <h3 className="mt-4 text-base font-medium text-foreground">
              {s.title}
            </h3>
            <p className="mt-1.5 flex-1 text-sm leading-relaxed text-muted-foreground">
              {s.body}
            </p>
            <p className="mt-4 border-t border-border pt-3 font-mono text-[11px] text-muted-foreground transition-colors group-hover:text-foreground">
              {s.footer}
            </p>
          </Link>
        ))}
      </div>

      <p className="mt-6 flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono text-[10px] tracking-widest text-muted-foreground">
        <span className="text-primary">ALSO ON DECK:</span>
        {ALSO_ON_DECK.map((item, i) => (
          <span key={item} className="flex items-center gap-x-3">
            {i > 0 && <span aria-hidden className="text-muted-foreground/50">·</span>}
            {item}
          </span>
        ))}
      </p>
    </section>
  );
}
