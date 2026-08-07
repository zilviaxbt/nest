import Link from "next/link";
import { SectionKicker } from "@/components/landing/SectionKicker";
import { DEAD_TABS, NEST_TAB } from "@/components/landing/deck-data";

/** "01 / THE OLD WAY" — six dead browser tabs collapse into one Nest tab. */
export function TabGraveyard() {
  return (
    <section className="mx-auto max-w-6xl px-5 pb-20 pt-24 sm:px-8">
      <SectionKicker num="01" title="THE OLD WAY" />
      <h2 className="mt-3 max-w-2xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
        You already use all of this. In six different tabs.
      </h2>

      <p className="sr-only">
        The six tabs Nest replaces: a dexscreener trending view, an etherscan
        transaction, a swap approval UI, a 12-wallet portfolio app, a bubblemap
        cluster tool, and an alerts bot with 47 unread.
      </p>
      <div aria-hidden className="mt-10 select-none border-b border-border">
        <div className="flex flex-wrap items-end gap-1.5 [&>*]:translate-y-px">
          {DEAD_TABS.map((tab) => (
            <span
              key={tab}
              className="inline-flex cursor-default items-center gap-2 rounded-t-lg border border-b-0 border-border/70 bg-secondary/30 px-4 py-2 font-mono text-xs text-muted-foreground"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/50" />
              {tab}
              <span className="text-[10px] text-[hsl(var(--destructive))]">×</span>
            </span>
          ))}
        </div>
      </div>

      <div className="mt-8 border-b border-primary/40">
        <div className="flex items-end [&>*]:translate-y-px">
          <Link
            href="/screener"
            className="inline-flex items-center gap-2.5 rounded-t-lg border border-b-0 border-primary/50 bg-card px-5 py-2.5 font-mono text-sm text-foreground shadow-[0_-8px_28px_-12px_hsl(var(--primary)/0.35)] transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <span aria-hidden className="h-2 w-2 rounded-full bg-primary" />
            {NEST_TAB}
          </Link>
        </div>
      </div>

      <p className="mt-4 text-sm text-muted-foreground">
        Same chain. Same data. One window. That&apos;s the whole pitch.
      </p>
    </section>
  );
}
