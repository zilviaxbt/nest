export const metadata = {
  title: "Alerts & Notifications | Nest",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

export default function NotificationsPage() {
  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      {/* ── Header ── */}
      <div className="rounded-2xl border border-primary/15 bg-gradient-to-b from-primary/[0.04] to-transparent p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-primary/10 ring-1 ring-primary/25 shadow-[0_0_30px_hsl(45_96%_50%/0.08)]">
            <svg
              className="h-6 w-6 text-primary drop-shadow-[0_0_6px_hsl(45_96%_50%/0.5)]"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
              <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
            </svg>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-extrabold tracking-tight text-foreground">
                Alerts &amp; Notifications
              </h1>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-[10px] font-bold text-primary">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
                  <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-primary" />
                </span>
                Coming Soon
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground/60">Customizable alerts, wallet monitoring &amp; sniping tools</p>
          </div>
        </div>

        <p className="text-sm text-muted-foreground leading-relaxed max-w-xl">
          Stay ahead of the market with fully customizable alerts, wallet
          monitoring, and new-pool sniping tools — all in one place.
        </p>

        {/* Feature pills — compact inline */}
        <div className="mt-4 grid gap-2.5 sm:grid-cols-3">
          {[
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                  <polyline points="16 7 22 7 22 13" />
                </svg>
              ),
              title: "Price Alerts",
              desc: "Set target prices on any pair and get notified instantly when they hit.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="6" width="20" height="14" rx="2" />
                  <path d="M2 10h20" />
                  <circle cx="18" cy="16" r="1.5" />
                  <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
                </svg>
              ),
              title: "Wallet Tracker",
              desc: "Follow any wallet and get alerts on trades, transfers, or liquidity adds.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M2 12h20" />
                  <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                </svg>
              ),
              title: "Whale Alerts",
              desc: "Get notified when large trades occur on any pool you're watching.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
                  <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
                  <circle cx="16" cy="8" r="1.5" />
                </svg>
              ),
              title: "New Pool Alerts",
              desc: "Be the first to know when a new liquidity pool is created.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
                </svg>
              ),
              title: "Sniper — Instant Detection",
              desc: "Get notified the moment a new pool or token launches — before anyone else.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 12l2 2 4-4" />
                  <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              ),
              title: "Safety Checks",
              desc: "Built-in rug-pull detection and contract scanning before you trade.",
            },
          ].map((f) => (
            <div
              key={f.title}
              className="group flex items-start gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5 transition-colors hover:border-primary/20 hover:bg-primary/[0.03]"
            >
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary group-hover:bg-primary/15 transition-colors mt-0.5">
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
          Alerts, Notifications &amp; Sniper tools are currently in development.
          You&apos;ll be able to configure all of these from a single dashboard.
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
              Premium Alerts
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              Premium features are unlocked by burning <span className="font-bold text-fuchsia-300">${premiumSymbol}</span> tokens.
              Burn premium tokens to gain access to advanced alerts, whale tracking, and sniper tools when this feature launches.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
