export default function WalletPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-20 text-center">
      {/* Wallet icon */}
      <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-violet-500/10 ring-1 ring-violet-500/30 shadow-[0_0_40px_rgba(139,92,246,0.1)]">
        <svg
          className="h-10 w-10 text-violet-400 drop-shadow-[0_0_8px_rgba(139,92,246,0.5)]"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="2" y="6" width="20" height="14" rx="2" />
          <path d="M2 10h20" />
          <circle cx="18" cy="16" r="1.5" />
          <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
        </svg>
      </div>

      <h1 className="text-3xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-purple-400">
        Moonfolio
      </h1>
      <p className="mt-3 text-sm text-muted-foreground max-w-md mx-auto leading-relaxed">
        Connect your GalaChain Web3 wallet to track your entire portfolio,
        analyze your trading performance, and sync favorites across devices.
      </p>

      {/* Feature cards */}
      <div className="mt-10 grid gap-4 sm:grid-cols-3">
        {[
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                <polyline points="16 7 22 7 22 13" />
              </svg>
            ),
            title: "PnL Tracker",
            desc: "Auto-calculate realized & unrealized gains, cost basis, and full trade history for every token you've touched.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <path d="M15 9l-6 6" />
                <path d="M12 2v4" />
                <path d="M12 18v4" />
                <path d="M4.93 4.93l2.83 2.83" />
                <path d="M16.24 16.24l2.83 2.83" />
              </svg>
            ),
            title: "Portfolio Breakdown",
            desc: "Visual pie chart showing your token allocation, with a historical value chart tracking your portfolio over time.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
              </svg>
            ),
            title: "Favorites Sync",
            desc: "Save your favorite pairs and watchlists to your wallet — access them from any device.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="rounded-xl border border-border/60 bg-card/60 p-5 text-left transition-colors hover:border-violet-500/30 hover:bg-violet-500/[0.04]"
          >
            <div className="mb-3 inline-flex h-9 w-9 items-center justify-center rounded-lg bg-violet-500/10 text-violet-400">
              {f.icon}
            </div>
            <h3 className="text-sm font-bold text-foreground">{f.title}</h3>
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              {f.desc}
            </p>
          </div>
        ))}
      </div>

      {/* Coming Soon */}
      <div className="mt-12 flex flex-col items-center gap-3">
        <div className="inline-flex items-center gap-2 rounded-full border border-violet-500/30 bg-violet-500/10 px-5 py-2 text-sm font-bold text-violet-300 shadow-[0_0_20px_rgba(139,92,246,0.1)]">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-violet-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-violet-500" />
          </span>
          Coming Soon
        </div>
        <p className="text-xs text-muted-foreground/60 max-w-sm">
          Moonfolio is currently in development. Connect your wallet soon to
          unlock the ultimate GalaChain portfolio experience.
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
