/** Placeholders for WhenVisible-deferred screener strips. */

export function CardStripFallback({ cards = 8, width = 120 }: { cards?: number; width?: number }) {
  return (
    <section className="min-w-0 w-full overflow-hidden">
      <div className="skeleton mb-2 h-3 w-28 rounded" />
      <div className="flex gap-2 overflow-hidden">
        {Array.from({ length: cards }).map((_, i) => (
          <div
            key={i}
            className="skeleton flex-shrink-0 aspect-[3/4] rounded-xl"
            style={{ width }}
          />
        ))}
      </div>
    </section>
  );
}

export function SwapPanelFallback() {
  return <div className="skeleton h-[420px] w-full rounded-lg" />;
}
