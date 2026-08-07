import { DexStatsWidget } from "@/components/home/DexStatsWidget";

/** SSR Suspense fallback while Nest `/listed-tokens` resolves. */
export function LiveDexSkeleton({ dexUrl = "" }: { dexUrl?: string }) {
  return (
    <section id="live-dex-pairs">
      <div className="mb-2 flex items-center gap-3">
        <h2 className="terminal-title shrink-0">Live DEX Tokens</h2>
        {dexUrl ? (
          <a
            href={dexUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="terminal-title rounded transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Open DEX ↗
          </a>
        ) : null}
        <DexStatsWidget ready={false} />
      </div>
      {/* Geometry-matched to the table organism: rows ride var(--row-h). */}
      <div className="space-y-1 rounded border border-border bg-card p-2">
        {Array.from({ length: 12 }).map((_, i) => (
          <div key={i} className="skeleton h-[var(--row-h)] rounded" />
        ))}
      </div>
    </section>
  );
}
