import { DexStatsWidget } from "@/components/home/DexStatsWidget";

/** SSR Suspense fallback while Nest `/listed-tokens` resolves. */
export function LiveDexSkeleton({ dexUrl = "" }: { dexUrl?: string }) {
  return (
    <section id="live-dex-pairs">
      <div className="flex items-center gap-3 mb-2">
        <h2 className="text-xs font-semibold text-foreground uppercase tracking-wider shrink-0">
          Live DEX Tokens
        </h2>
        {dexUrl ? (
          <a
            href={dexUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[10px] text-primary hover:text-primary/80 transition-colors"
          >
            Open DEX ↗
          </a>
        ) : null}
        <DexStatsWidget ready={false} />
      </div>
      <div className="space-y-1 rounded border border-border bg-card p-2">
        {Array.from({ length: 12 }).map((_, i) => (
          <div key={i} className="h-7 motion-safe:animate-pulse rounded bg-muted/30" />
        ))}
      </div>
    </section>
  );
}
