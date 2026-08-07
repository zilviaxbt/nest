export const metadata = {
  title: "DEX Boost | Nest",
  description:
    "Boost your token's visibility on Nest DEX Screener. Promote your project to thousands of active traders.",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

export default function DexBoostPage() {
  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      {/* ── Header ── */}
      <div className="rounded-2xl border border-orange-500/15 bg-gradient-to-b from-orange-500/[0.04] to-transparent p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-orange-500/10 ring-1 ring-orange-500/25 shadow-[0_0_30px_rgba(249,115,22,0.08)]">
            <svg
              className="h-6 w-6 text-orange-400 drop-shadow-[0_0_6px_rgba(251,146,60,0.5)]"
              viewBox="0 0 24 24"
              fill="currentColor"
            >
              <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
            </svg>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-red-400 via-orange-400 to-yellow-400">
                DEX Boost
              </h1>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-orange-500/30 bg-orange-500/10 px-2.5 py-0.5 text-[10px] font-bold text-orange-300">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-orange-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-orange-500" />
                </span>
                Coming Soon
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground/60">Promote your token on Nest</p>
          </div>
        </div>

        <p className="text-sm text-muted-foreground leading-relaxed max-w-xl">
          Supercharge your token&apos;s visibility on Nest. Get featured on
          the trending bar, promoted placements, and priority in search results so
          thousands of active Robinhood Chain traders discover your project.
        </p>

        {/* Feature pills — compact inline */}
        <div className="mt-4 grid gap-2.5 sm:grid-cols-2">
          {[
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                  <polyline points="16 7 22 7 22 13" />
                </svg>
              ),
              title: "Trending Placement",
              desc: "Pin your token to the trending banner so every visitor sees it.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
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
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
                </svg>
              ),
              title: "Priority Search",
              desc: "Appear first when traders search for tokens in your category.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
              ),
              title: "Update Token Info",
              desc: "Change your token's bio, description, social links, website, and other profile details.",
            },
          ].map((f) => (
            <div
              key={f.title}
              className="group flex items-start gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5 transition-colors hover:border-orange-500/20 hover:bg-orange-500/[0.03]"
            >
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-orange-500/10 text-orange-400 group-hover:bg-orange-500/15 transition-colors mt-0.5">
                {f.icon}
              </div>
              <div className="min-w-0">
                <h3 className="text-[11px] font-bold text-foreground">{f.title}</h3>
                <p className="text-[10px] text-muted-foreground/60 leading-relaxed">
                  {f.desc}
                </p>
              </div>
            </div>
          ))}
        </div>

        <p className="mt-4 text-[10px] text-muted-foreground/40 leading-relaxed">
          DEX Boost is currently in development. Interested in promoting your
          project? <a href="/contactus" className="text-primary hover:underline">Reach out to the Nest team</a> to get early access.
        </p>
      </div>

      {/* ── Premium / ${premiumSymbol} burn note ── */}
      <div className="mt-4 rounded-xl border border-fuchsia-500/20 bg-fuchsia-500/[0.03] p-5">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-fuchsia-500/10 text-fuchsia-400 mt-0.5">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <div>
            <h3 className="text-sm font-bold text-foreground">
              Powered by ${premiumSymbol} Burns
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              Premium features are unlocked by burning <span className="font-bold text-fuchsia-300">${premiumSymbol}</span> tokens.
              This creates deflationary pressure and benefits all ${premiumSymbol} holders while giving your project maximum visibility.
              More details coming soon.
            </p>
          </div>
        </div>
      </div>

    </div>
  );
}
