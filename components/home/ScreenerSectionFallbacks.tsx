/** Placeholders for WhenVisible-deferred screener strips. */

export function CardStripFallback({ cards = 8, width = 120 }: { cards?: number; width?: number }) {
  return (
    <section className="min-w-0 w-full overflow-hidden">
      <div className="mb-2 h-4 w-28 motion-safe:animate-pulse rounded bg-muted/30" />
      <div className="flex gap-2 overflow-hidden">
        {Array.from({ length: cards }).map((_, i) => (
          <div
            key={i}
            className="flex-shrink-0 aspect-[3/4] motion-safe:animate-pulse rounded-xl bg-white/[0.03]"
            style={{ width }}
          />
        ))}
      </div>
    </section>
  );
}

export function SwapPanelFallback() {
  return <div className="h-[420px] w-full motion-safe:animate-pulse rounded-lg bg-muted/20" />;
}
