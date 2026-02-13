export const metadata = {
  title: "Bubble Maps | MoonWatcher",
};

export default function BubbleMapsPage() {
  return (
    <div className="flex flex-col items-center justify-center py-24 gap-4">
      <svg
        className="h-14 w-14 text-primary/40"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      >
        <circle cx="8" cy="8" r="5" />
        <circle cx="17" cy="15" r="4" />
        <circle cx="7" cy="18" r="3" />
      </svg>
      <h1 className="text-lg font-bold text-foreground">Bubble Maps</h1>
      <p className="text-sm text-muted-foreground text-center max-w-md">
        Visualize GalaChain token holder distributions with interactive bubble map charts.
      </p>
      <p className="text-xs text-muted-foreground/60 text-center max-w-sm">
        Explore token address clusters, identify top holders, and spot concentration patterns across any GalaChain token.
      </p>
      <span className="text-[10px] text-primary/70 border border-primary/30 rounded px-2 py-0.5 mt-2">
        Coming Soon
      </span>
      <div className="mt-4 inline-flex items-center gap-2.5 rounded-lg border border-amber-500/20 bg-amber-500/[0.05] px-4 py-2.5 max-w-sm">
        <svg className="h-4 w-4 shrink-0 text-amber-400" viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
        </svg>
        <span className="text-[11px] text-amber-300/80 leading-snug text-left">
          Premium features are unlocked by burning <span className="font-bold text-amber-300">$MOON</span>. Burn MOON tokens to gain access when this feature launches.
        </span>
      </div>
    </div>
  );
}
