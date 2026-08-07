/**
 * Terminal-styled route loading skeleton. Rendered by loading.tsx boundaries
 * so every navigation commits instantly with feedback instead of freezing on
 * the outgoing page. Server component — zero JS.
 *
 * Aurora Wave 5 burn-down: blocks use the sanctioned .skeleton two-step
 * opacity (globals.css — 0.5→0.8→0.5, static under reduced motion); the old
 * animate-pulse (and its pulsing primary dot — banned chrome) is gone. The
 * label strip stays real text with the em-dash placeholder voice.
 */
export function RouteLoading({ label = "LOADING" }: { label?: string }) {
  return (
    <div className="flex min-h-[60vh] flex-col gap-3 py-2" role="status">
      <span className="sr-only">Loading page</span>
      <div
        aria-hidden
        className="flex h-9 items-center gap-2 rounded-lg border border-border bg-card/60 px-3"
      >
        <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {label} —
        </span>
      </div>
      <div aria-hidden className="grid grid-cols-12 gap-3">
        <div className="skeleton col-span-12 h-64 rounded-lg lg:col-span-8 lg:h-96" />
        <div className="skeleton col-span-12 h-64 rounded-lg lg:col-span-4 lg:h-96" />
        <div className="skeleton col-span-6 h-40 rounded-lg lg:col-span-4" />
        <div className="skeleton col-span-6 h-40 rounded-lg lg:col-span-4" />
        <div className="skeleton hidden h-40 rounded-lg lg:col-span-4 lg:block" />
      </div>
    </div>
  );
}
