export const metadata = {
  title: "Gainers & Losers | MoonWatcher",
};

const PLACEHOLDER_ROWS = 10;

export default function GainersLosersPage() {
  return (
    <div className="space-y-6">
      {/* Page header */}
      <div className="text-center max-w-xl mx-auto">
        <h1 className="text-2xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-green-400 to-red-400">
          Gainers &amp; Losers
        </h1>
        <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
          The biggest movers across GalaChain DEX. Spot momentum shifts at a glance.
        </p>
      </div>

      {/* Two-column layout */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* ===== GAINERS — The Sea of Tranquility ===== */}
        <div className="rounded-xl border border-border bg-card overflow-hidden">
          {/* Header */}
          <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border bg-green-500/[0.03]">
            {/* Moon icon — lit side */}
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-green-500/10">
              <svg className="h-4 w-4 text-green-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />
              </svg>
            </div>
            <div>
              <h2 className="text-sm font-bold text-green-400">The Sea of Tranquility</h2>
              <p className="text-[10px] text-muted-foreground/60">Top Gainers — 24h</p>
            </div>
            <svg className="h-5 w-5 text-green-500/40 ml-auto" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
              <polyline points="16 7 22 7 22 13" />
            </svg>
          </div>

          {/* Table */}
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-2 text-left font-medium w-8">#</th>
                <th className="px-4 py-2 text-left font-medium">Token</th>
                <th className="px-4 py-2 text-right font-medium">Price</th>
                <th className="px-4 py-2 text-right font-medium">24h %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {Array.from({ length: PLACEHOLDER_ROWS }).map((_, i) => (
                <tr key={i} className="transition-colors hover:bg-green-500/[0.04]">
                  <td className="px-4 py-2.5 text-muted-foreground/50 tabular-nums">{i + 1}</td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="h-5 w-5 rounded-full bg-muted/30 animate-pulse" />
                      <span className="h-3 w-16 rounded bg-muted/20 animate-pulse" />
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <span className="h-3 w-12 rounded bg-muted/20 animate-pulse inline-block" />
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <span className="h-3 w-10 rounded bg-green-500/10 animate-pulse inline-block" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* ===== LOSERS — The Sea of Despair ===== */}
        <div className="rounded-xl border border-border bg-card overflow-hidden">
          {/* Header */}
          <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border bg-red-500/[0.03]">
            {/* Moon icon — dark side */}
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-red-500/10">
              <svg className="h-4 w-4 text-red-400" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                <circle cx="12" cy="12" r="9" opacity="0.3" />
                <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" fill="currentColor" opacity="0.7" />
              </svg>
            </div>
            <div>
              <h2 className="text-sm font-bold text-red-400">The Sea of Despair</h2>
              <p className="text-[10px] text-muted-foreground/60">Top Losers — 24h</p>
            </div>
            <svg className="h-5 w-5 text-red-500/40 ml-auto" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="22 17 13.5 8.5 8.5 13.5 2 7" />
              <polyline points="16 17 22 17 22 11" />
            </svg>
          </div>

          {/* Table */}
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-2 text-left font-medium w-8">#</th>
                <th className="px-4 py-2 text-left font-medium">Token</th>
                <th className="px-4 py-2 text-right font-medium">Price</th>
                <th className="px-4 py-2 text-right font-medium">24h %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {Array.from({ length: PLACEHOLDER_ROWS }).map((_, i) => (
                <tr key={i} className="transition-colors hover:bg-red-500/[0.04]">
                  <td className="px-4 py-2.5 text-muted-foreground/50 tabular-nums">{i + 1}</td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="h-5 w-5 rounded-full bg-muted/30 animate-pulse" />
                      <span className="h-3 w-16 rounded bg-muted/20 animate-pulse" />
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <span className="h-3 w-12 rounded bg-muted/20 animate-pulse inline-block" />
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <span className="h-3 w-10 rounded bg-red-500/10 animate-pulse inline-block" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ===== VOLUME MOVERS — Stargazers ===== */}
      <div className="rounded-xl border border-border bg-card overflow-hidden">
        {/* Header */}
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border bg-cyan-500/[0.03]">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-cyan-500/10">
            <svg className="h-4 w-4 text-cyan-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <div>
            <h2 className="text-sm font-bold text-cyan-400">Stargazers</h2>
            <p className="text-[10px] text-muted-foreground/60">Biggest Volume Movers — 24h</p>
          </div>
          <svg className="h-5 w-5 text-cyan-500/40 ml-auto" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 3v18h18" />
            <path d="M7 16l4-8 4 5 5-9" />
          </svg>
        </div>

        {/* Table */}
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-border text-[10px] uppercase tracking-wider text-muted-foreground">
              <th className="px-4 py-2 text-left font-medium w-8">#</th>
              <th className="px-4 py-2 text-left font-medium">Token</th>
              <th className="px-4 py-2 text-right font-medium">Price</th>
              <th className="px-4 py-2 text-right font-medium">24h Volume</th>
              <th className="px-4 py-2 text-right font-medium">Vol Change</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/40">
            {Array.from({ length: PLACEHOLDER_ROWS }).map((_, i) => (
              <tr key={i} className="transition-colors hover:bg-cyan-500/[0.04]">
                <td className="px-4 py-2.5 text-muted-foreground/50 tabular-nums">{i + 1}</td>
                <td className="px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="h-5 w-5 rounded-full bg-muted/30 animate-pulse" />
                    <span className="h-3 w-16 rounded bg-muted/20 animate-pulse" />
                  </div>
                </td>
                <td className="px-4 py-2.5 text-right">
                  <span className="h-3 w-12 rounded bg-muted/20 animate-pulse inline-block" />
                </td>
                <td className="px-4 py-2.5 text-right">
                  <span className="h-3 w-14 rounded bg-muted/20 animate-pulse inline-block" />
                </td>
                <td className="px-4 py-2.5 text-right">
                  <span className="h-3 w-10 rounded bg-cyan-500/10 animate-pulse inline-block" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Coming Soon */}
      <div className="flex flex-col items-center gap-3 pt-4 pb-8">
        <div className="inline-flex items-center gap-2 rounded-full border border-cyan-500/30 bg-cyan-500/10 px-5 py-2 text-sm font-bold text-cyan-300 shadow-[0_0_20px_rgba(6,182,212,0.1)]">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-cyan-500" />
          </span>
          Coming Soon
        </div>
        <p className="text-xs text-muted-foreground/60 max-w-sm text-center">
          Live data is on the way. These tables will auto-populate with real-time
          price changes across all GalaChain DEX pools.
        </p>
        <div className="mt-4 inline-flex items-center gap-2.5 rounded-lg border border-amber-500/20 bg-amber-500/[0.05] px-4 py-2.5 max-w-sm">
          <svg className="h-4 w-4 shrink-0 text-amber-400" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
          </svg>
          <span className="text-[11px] text-amber-300/80 leading-snug text-left">
            Premium features are unlocked by burning <span className="font-bold text-amber-300">$MOON</span>. Burn MOON tokens to gain access when this feature launches.
          </span>
        </div>
      </div>
    </div>
  );
}
