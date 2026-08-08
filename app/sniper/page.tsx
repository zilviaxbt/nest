export const metadata = {
  title: "Sniper | Nest",
  description: "Snipe new Robinhood Chain token pools the instant they go live.",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

/**
 * Sniper — Aurora Wave 4 INTEL surface (docs/AURORA.md → Rollout waves).
 * A pre-launch page: page-header grammar, solid surface, token-only
 * chrome. No pulsing "coming soon" dots, no glow, no gradient text — a
 * mono chip states the status and the cards state the plan.
 */
export default function SniperPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto max-w-2xl space-y-4">
      {/* No page title: the app header's breadcrumb already says INTEL /
          SNIPER. The status chip rides the description line — the copy is
          long, so the row stacks below sm. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <p className="min-w-0 max-w-md text-[13px] leading-relaxed text-muted-foreground">
          Be the first to know. Sniper automatically detects new liquidity pools
          the instant they appear on Robinhood Chain DEX and runs safety checks so
          you can trade with confidence.
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
            Coming soon
          </span>
        </div>
      </div>

      {/* Feature cards — L1 panels, hairline borders, primary-tinted icon tiles */}
      <div className="grid gap-3 sm:grid-cols-2">
        {[
          {
            icon: (
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
            ),
            title: "Instant detection",
            desc: "Get notified the moment a new DEX pool is created or a new token launches — before anyone else sees it.",
          },
          {
            icon: (
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 12l2 2 4-4" />
                <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            ),
            title: "Safety checks",
            desc: "Built-in rug-pull detection and contract scanning so you can evaluate new tokens before trading.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="rounded border border-border bg-card p-5 transition-colors duration-150 hover:border-foreground/25"
          >
            <div className="mb-3 inline-flex h-9 w-9 items-center justify-center rounded bg-primary/10 text-primary">
              {f.icon}
            </div>
            <h2 className="text-[13px] font-semibold text-foreground">{f.title}</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
              {f.desc}
            </p>
          </div>
        ))}
      </div>

      <p className="max-w-sm text-[12px] text-muted-foreground/70">
        Sniper is currently in development. Stay tuned for the fastest way to
        enter new Robinhood Chain pools.
      </p>

      {/* Premium note — risk/heat register, tokens only */}
      <div className="flex max-w-sm items-start gap-2.5 rounded border border-heat/25 bg-heat/[0.12] px-4 py-2.5">
        <svg className="mt-0.5 h-4 w-4 shrink-0 text-heat" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
          <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
        </svg>
        <span className="text-[11px] leading-snug text-heat">
          Premium features are unlocked by burning{" "}
          <span className="font-mono font-semibold">${premiumSymbol}</span>. Burn
          premium tokens to gain access when this feature launches.
        </span>
      </div>
    </div>
  );
}
