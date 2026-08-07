import { RoostStrip } from "@/components/landing/RoostStrip";
import { SectionKicker } from "@/components/landing/SectionKicker";
import {
  formatStatCount,
  type LandingStats,
} from "@/lib/landing/fetch-stats";

type Cell = {
  value: string;
  valueClass: string;
  label: string;
  sublabel: string;
};

/**
 * "04 / INSTRUMENTATION" — live proof row. Real counts or an honest
 * "SYNCING" state; never invented totals. Below the counters, the RoostStrip
 * client island shows the live top-3 movers from the shared pools cache
 * (Wave 6: "ProofRow gains the live Roost strip").
 */
export function ProofRow({ live }: { live: LandingStats | null }) {
  const count = (n: number | undefined, sublabel: string): Pick<Cell, "value" | "valueClass" | "sublabel"> =>
    live && n != null
      ? { value: formatStatCount(n), valueClass: "text-foreground", sublabel }
      : {
          value: "——",
          valueClass: "text-muted-foreground",
          sublabel: "SYNCING — LIVE INDEX",
        };

  const cells: Cell[] = [
    { label: "Pairs indexed", ...count(live?.pairs, "ROBINHOOD CHAIN + EVM") },
    { label: "Tokens tracked", ...count(live?.tokens, "WITH HOLDER MAPS") },
    { label: "Swaps indexed", ...count(live?.swaps, "ROUTE-SIMULATED") },
    {
      value: "0%",
      valueClass: "text-[hsl(var(--success))]",
      label: "Custodial risk",
      sublabel: "YOUR KEYS. ALWAYS.",
    },
  ];

  return (
    <section className="border-y border-border bg-card/40">
      <div className="mx-auto max-w-6xl px-5 py-12 sm:px-8">
        <SectionKicker num="04" title="INSTRUMENTATION" className="mb-8" />
        <h2 className="sr-only">Live platform instrumentation</h2>
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border lg:grid-cols-4">
          {cells.map((cell) => (
            <div key={cell.label} className="flex flex-col bg-background p-6">
              <span aria-hidden className="mb-3 h-0.5 w-6 bg-primary" />
              <p
                className={`font-mono text-3xl font-medium tabular-nums lg:text-4xl ${cell.valueClass}`}
              >
                {cell.value}
              </p>
              <p className="mt-1.5 text-sm text-muted-foreground">{cell.label}</p>
              <p className="mt-1 font-mono text-[10px] uppercase tracking-widest text-primary/70">
                {cell.sublabel}
              </p>
            </div>
          ))}
        </div>
        <RoostStrip />
      </div>
    </section>
  );
}
