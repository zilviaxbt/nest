import { DexStatsWidget } from "@/components/home/DexStatsWidget";

/** SSR Suspense fallback while Nest `/listed-tokens` resolves. */
export function LiveDexSkeleton() {
  return (
    <section id="live-dex-pairs">
      <div className="mb-2 flex items-center gap-3">
        <h2 className="terminal-title shrink-0">Live DEX Tokens</h2>
        {/* External DEX link removed 2026-08-21 (owner) — mirror of LiveDexSection. */}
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
