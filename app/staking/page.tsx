import { PageHeader } from "@/components/layout/PageHeader";

export const metadata = {
  title: "Staking | Nest",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

/**
 * Staking — Aurora Wave 5 EARN surface (docs/AURORA.md → Rollout waves).
 * Grammar pass only: page-header with the Earn breadcrumb, solid surface,
 * token-only chrome (--heat is the burn register, primary carries reward
 * emphasis), mono numerics, no pulsing dots / gradient text / glow. The
 * plan's content is unchanged.
 */
export default function StakingPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto max-w-4xl space-y-4">
      <PageHeader breadcrumb={["Earn", "Staking"]} title={`$${premiumSymbol} Staking`}>
        <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
          Coming soon
        </span>
      </PageHeader>

      <p className="max-w-xl text-[13px] leading-relaxed text-muted-foreground">
        Stake your ${premiumSymbol} tokens to earn a share of the distribution and
        platform fees as a bonus reward. A sustainable model designed to benefit long-term holders.
        By staking ${premiumSymbol}, users may also receive rewards in other tokens such as $BENE or $DGOG.
      </p>

      {/* Planning caveat — risk/heat register, tokens only */}
      <div className="flex max-w-xl items-start gap-2.5 rounded border border-heat/25 bg-heat/[0.12] px-4 py-2.5">
        <svg className="mt-0.5 h-3.5 w-3.5 shrink-0 text-heat" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <p className="text-[11px] leading-relaxed text-heat">
          All numbers and estimates below are subject to discussion and are still
          undergoing planning to ensure long-term sustainability and price health.
          Tokens may be required to be locked on-chain to be eligible for staking rewards.
        </p>
      </div>

      {/* ── Fee distribution breakdown ── */}
      <section className="space-y-3">
        <div>
          <h2 className="terminal-title">How platform fees are distributed</h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground/70">
            During the 4-year staking program
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          {/* 50% — Stakers */}
          <div className="rounded border border-border bg-card p-5">
            <p className="num text-[32px] font-medium leading-tight text-primary">50%</p>
            <p className="mt-1 text-[13px] font-semibold text-foreground">Staking rewards</p>
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
              Distributed as <span className="font-semibold text-foreground">bonus tokens</span> to
              all stakers, on top of the 1M ${premiumSymbol} tokens allocated for the staking program.
            </p>
          </div>

          {/* 25% — Burn */}
          <div className="rounded border border-border bg-card p-5">
            <p className="num text-[32px] font-medium leading-tight text-heat">25%</p>
            <p className="mt-1 text-[13px] font-semibold text-foreground">Burned forever</p>
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
              Permanently removed from circulation, creating{" "}
              <span className="font-semibold text-foreground">deflationary pressure</span> and
              increasing the value of remaining ${premiumSymbol} tokens over time.
            </p>
          </div>

          {/* 25% — Team */}
          <div className="rounded border border-border bg-card p-5">
            <p className="num text-[32px] font-medium leading-tight text-foreground">25%</p>
            <p className="mt-1 text-[13px] font-semibold text-foreground">Team &amp; development</p>
            <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
              Funds ongoing <span className="font-semibold text-foreground">platform development</span>,
              infrastructure costs, and ensures the team can continue building and improving Nest.
            </p>
          </div>
        </div>
      </section>

      {/* ── Premium bonus ── */}
      <div className="rounded border border-border bg-card p-5">
        <div className="flex items-start gap-4">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded bg-primary/10 text-primary">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <div>
            <h3 className="text-[13px] font-semibold text-foreground">Premium staking bonus</h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
              Premium users may receive
              <span className="font-semibold text-foreground"> bonus staking rewards</span> on
              top of the standard distribution. Hold a premium subscription while staking
              to be eligible for enhanced reward multipliers and exclusive bonus pools.
            </p>
          </div>
        </div>
      </div>

      {/* ── Staking pool info ── */}
      <div className="rounded border border-border bg-card p-5">
        <div className="flex items-start gap-4">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded bg-primary/10 text-primary">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <circle cx="12" cy="12" r="10" />
              <path d="M12 8v4l3 3" />
            </svg>
          </div>
          <div>
            <h3 className="text-[13px] font-semibold text-foreground">Staking rewards pool</h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
              A total of <span className="num font-semibold text-foreground">1,000,000 ${premiumSymbol}</span> tokens
              will be distributed over <span className="font-semibold text-foreground">4 years</span> following
              a halving schedule — the allocation is cut in half every 6 months, heavily rewarding early stakers.
              The more ${premiumSymbol} you stake, the bigger your share of the rewards.
              During this period, <span className="font-semibold text-foreground">50% of platform fees</span> are
              added as bonus rewards on top of the token distribution.
              After the 4-year program ends, staking rewards transition to a{" "}
              <span className="font-semibold text-foreground">fee-only model</span>.
            </p>
          </div>
        </div>
      </div>

      {/* ── Halving schedule ── */}
      <div className="rounded border border-border bg-card p-5">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="terminal-title">4-year halving schedule</h3>
          <span className="num text-[10px] text-muted-foreground/70">
            1,000,000 ${premiumSymbol} total
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {[
            { period: "Months 1–6", amount: "500,000" },
            { period: "Months 7–12", amount: "250,000" },
            { period: "Months 13–18", amount: "125,000" },
            { period: "Months 19–24", amount: "62,500" },
            { period: "Months 25–30", amount: "31,250" },
            { period: "Months 31–36", amount: "15,625" },
            { period: "Months 37–42", amount: "7,813" },
            { period: "Months 43–48", amount: "3,906" },
          ].map((h, i) => (
            <div
              key={h.period}
              className="rounded border border-border bg-card/60 p-2.5 text-center"
            >
              <p className="mb-0.5 font-mono text-[9px] text-muted-foreground/70">{h.period}</p>
              <p className="num text-[13px] font-semibold text-foreground">{h.amount}</p>
              <p className="font-mono text-[9px] text-muted-foreground/70">${premiumSymbol}</p>
              {i < 7 && (
                <p className="mt-0.5 font-mono text-[9px] text-muted-foreground">÷2 →</p>
              )}
            </div>
          ))}
        </div>
        <p className="mt-3 text-center text-[10px] text-muted-foreground/70">
          + 50% of platform fees added as bonus rewards each period
        </p>
      </div>

      {/* ── After Year 4 ── */}
      <div className="rounded border border-border bg-card p-5">
        <div className="flex items-start gap-4">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded bg-heat/[0.12] text-heat">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 2v4" />
              <path d="M12 18v4" />
              <path d="M4.93 4.93l2.83 2.83" />
              <path d="M16.24 16.24l2.83 2.83" />
              <path d="M2 12h4" />
              <path d="M18 12h4" />
              <path d="M4.93 19.07l2.83-2.83" />
              <path d="M16.24 7.76l2.83-2.83" />
            </svg>
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-[13px] font-semibold text-foreground">
              After Year 4 — fee-only model
            </h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
              Once the 1M token distribution is complete, staking transitions to a
              fully <span className="font-semibold text-foreground">sustainable fee-only model</span>.
              All platform fees will be split:
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2.5">
              <div className="rounded border border-border bg-card/60 p-3 text-center">
                <p className="num text-xl font-medium text-primary">50%</p>
                <p className="mt-0.5 text-[10px] font-semibold text-foreground">To stakers</p>
                <p className="mt-0.5 text-[9px] text-muted-foreground/70">Distributed to stakers</p>
              </div>
              <div className="rounded border border-border bg-card/60 p-3 text-center">
                <p className="num text-xl font-medium text-heat">50%</p>
                <p className="mt-0.5 text-[10px] font-semibold text-foreground">Burned</p>
                <p className="mt-0.5 text-[9px] text-muted-foreground/70">Permanently removed</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── How it works ── */}
      <section className="space-y-3">
        <h2 className="terminal-title">How staking works</h2>
        <div className="space-y-3">
          {[
            {
              step: "1",
              title: `Acquire $${premiumSymbol}`,
              desc: `Buy $${premiumSymbol} tokens on the Robinhood Chain DEX or earn them through platform activities.`,
            },
            {
              step: "2",
              title: "Stake your tokens",
              desc: `Each whole $${premiumSymbol} token you hold counts toward your staking position. No complex setup required — simply hold $${premiumSymbol} to start earning.`,
            },
            {
              step: "3",
              title: "More staked, bigger rewards",
              desc: `The more $${premiumSymbol} you stake, the larger your share of the reward distribution. Rewards are split proportionally across all stakers in the pool.`,
            },
          ].map((s) => (
            <div
              key={s.step}
              className="flex items-start gap-4 rounded border border-border bg-card p-4 transition-colors duration-150 hover:border-foreground/25"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-primary/10 font-mono text-sm font-semibold text-primary">
                {s.step}
              </div>
              <div>
                <h3 className="text-[13px] font-semibold text-foreground">{s.title}</h3>
                <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">
                  {s.desc}
                </p>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
