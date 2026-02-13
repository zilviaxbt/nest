export const metadata = {
  title: "Alerts & Notifications | MoonWatcher",
};

export default function NotificationsPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-20 text-center">
      {/* Bell icon */}
      <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-primary/10 ring-1 ring-primary/30 shadow-[0_0_40px_hsl(45_96%_50%/0.08)]">
        <svg
          className="h-10 w-10 text-primary/80"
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

      <h1 className="text-2xl font-extrabold tracking-tight text-foreground">
        Alerts &amp; Notifications
      </h1>
      <p className="mt-3 text-sm text-muted-foreground max-w-md mx-auto leading-relaxed">
        Stay ahead of the market with fully customizable alerts, wallet
        monitoring, and new-pool sniping tools — all in one place.
      </p>

      {/* Feature cards */}
      <div className="mt-10 grid gap-4 sm:grid-cols-2">
        {[
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
                <polyline points="16 7 22 7 22 13" />
              </svg>
            ),
            title: "Price Alerts",
            desc: "Set target prices on any pair and get notified instantly when they hit — never miss a breakout or dip again.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="6" width="20" height="14" rx="2" />
                <path d="M2 10h20" />
                <circle cx="18" cy="16" r="1.5" />
                <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
              </svg>
            ),
            title: "Wallet Tracker",
            desc: "Follow any GalaChain wallet address and receive alerts when it makes trades, transfers, or adds liquidity.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <path d="M2 12h20" />
                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
              </svg>
            ),
            title: "Whale Alerts",
            desc: "Get notified when large trades (Dolphins & Whales) occur on any pool you're watching.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
                <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
                <circle cx="16" cy="8" r="1.5" />
              </svg>
            ),
            title: "New Pool Alerts",
            desc: "Be the first to know when a new liquidity pool is created on GalaChain DEX.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
            ),
            title: "Sniper — Instant Detection",
            desc: "Get notified the moment a new pool is created — before anyone else sees it.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 12l2 2 4-4" />
                <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            ),
            title: "Sniper — Safety Checks",
            desc: "Built-in rug-pull detection and contract scanning so you can evaluate new tokens before trading.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="rounded-xl border border-border/60 bg-card/60 p-5 text-left transition-colors hover:border-primary/30 hover:bg-primary/[0.03]"
          >
            <div className="mb-3 inline-flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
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
        <div className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-5 py-2 text-sm font-bold text-primary shadow-[0_0_20px_hsl(45_96%_50%/0.08)]">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-primary" />
          </span>
          Coming Soon
        </div>
        <p className="text-xs text-muted-foreground/60 max-w-sm">
          Alerts, Notifications &amp; Sniper tools are currently in development.
          You&apos;ll be able to configure all of these from a single dashboard.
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
