export const metadata = {
  title: "DEX Boost | MoonWatcher",
  description:
    "Boost your token's visibility on MoonWatcher DEX Screener. Promote your project to thousands of active traders.",
};

export default function DexBoostPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-20 text-center">
      {/* Fire icon */}
      <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-gradient-to-br from-red-600/20 via-orange-500/20 to-yellow-500/20 ring-1 ring-red-500/30 shadow-[0_0_40px_rgba(239,68,68,0.15)]">
        <svg
          className="h-10 w-10 text-orange-400 drop-shadow-[0_0_8px_rgba(251,146,60,0.6)]"
          viewBox="0 0 24 24"
          fill="currentColor"
        >
          <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
        </svg>
      </div>

      {/* Heading */}
      <h1 className="text-3xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-red-400 via-orange-400 to-yellow-400">
        DEX Boost
      </h1>
      <p className="mt-3 text-sm text-muted-foreground max-w-md mx-auto leading-relaxed">
        Supercharge your token&apos;s visibility on MoonWatcher. Get featured on
        the trending bar, promoted placements, and priority in search results so
        thousands of active GalaChain traders discover your project.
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
            title: "Trending Placement",
            desc: "Pin your token to the trending banner so every visitor sees it.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M3 9h18" />
                <path d="M9 21V9" />
              </svg>
            ),
            title: "Banner Ads",
            desc: "Display your project banner across the screener and pair pages.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
              </svg>
            ),
            title: "Priority Search",
            desc: "Appear first when traders search for tokens in your category.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="rounded-xl border border-border/60 bg-card/60 p-5 text-left transition-colors hover:border-orange-500/30 hover:bg-orange-500/[0.04]"
          >
            <div className="mb-3 inline-flex h-9 w-9 items-center justify-center rounded-lg bg-orange-500/10 text-orange-400">
              {f.icon}
            </div>
            <h3 className="text-sm font-bold text-foreground">{f.title}</h3>
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              {f.desc}
            </p>
          </div>
        ))}
      </div>

      {/* CTA / Coming Soon */}
      <div className="mt-12 flex flex-col items-center gap-3">
        <div className="inline-flex items-center gap-2 rounded-full border border-orange-500/30 bg-orange-500/10 px-5 py-2 text-sm font-bold text-orange-300 shadow-[0_0_20px_rgba(249,115,22,0.12)]">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-orange-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-orange-500" />
          </span>
          Coming Soon
        </div>
        <p className="text-xs text-muted-foreground/60 max-w-sm">
          DEX Boost is currently in development. Interested in promoting your
          project? Reach out to the MoonWatcher team to get early access.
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
