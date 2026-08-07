export const metadata = {
  title: "Staking | Nest",
};

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

export default function StakingPage() {
  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      {/* ── Header ── */}
      <div className="rounded-2xl border border-violet-500/15 bg-gradient-to-b from-violet-500/[0.04] to-transparent p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-violet-500/10 ring-1 ring-violet-500/25 shadow-[0_0_30px_rgba(139,92,246,0.08)]">
            <svg
              className="h-6 w-6 text-violet-400 drop-shadow-[0_0_6px_rgba(139,92,246,0.5)]"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <path d="M16 8h-6a2 2 0 0 0 0 4h4a2 2 0 0 1 0 4H8" />
              <path d="M12 6v2" />
              <path d="M12 16v2" />
            </svg>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-violet-400 to-purple-400">
                ${premiumSymbol} Staking
              </h1>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-[10px] font-bold text-violet-300">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-violet-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-violet-500" />
                </span>
                Coming Soon
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground/60">
              Earn rewards by holding ${premiumSymbol}
            </p>
          </div>
        </div>

        <p className="text-sm text-muted-foreground leading-relaxed max-w-xl">
          Stake your ${premiumSymbol} tokens to earn a share of the distribution and
          platform fees as a bonus reward. A sustainable model designed to benefit long-term holders.
          By staking ${premiumSymbol}, users may also receive rewards in other tokens such as $BENE or $DGOG.
        </p>

        <div className="mt-4 flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/[0.04] px-3 py-2.5">
          <svg className="h-3.5 w-3.5 shrink-0 text-amber-400/60 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <p className="text-[10px] text-amber-300/70 leading-relaxed">
            All numbers and estimates below are subject to discussion and are still
            undergoing planning to ensure long-term sustainability and price health.
            Tokens may be required to be locked on-chain to be eligible for staking rewards.
          </p>
        </div>
      </div>

      {/* ── Fee Distribution breakdown ── */}
      <div className="mt-6">
        <h2 className="text-center text-xs font-semibold uppercase tracking-widest text-muted-foreground/60 mb-1">
          How Platform Fees Are Distributed
        </h2>
        <p className="text-center text-[10px] text-muted-foreground/40 mb-5">
          During the 4-year staking program
        </p>

        <div className="grid gap-4 sm:grid-cols-3">
          {/* 50% — Stakers */}
          <div className="relative rounded-xl border border-emerald-500/30 bg-emerald-500/[0.04] p-5 text-center overflow-hidden">
            <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-emerald-500/50 via-emerald-400 to-emerald-500/50" />
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 ring-1 ring-emerald-500/20">
              <svg className="h-6 w-6 text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
              </svg>
            </div>
            <p className="text-3xl font-extrabold text-emerald-400 tabular-nums">
              50%
            </p>
            <p className="mt-1 text-sm font-bold text-foreground">
              Staking Rewards
            </p>
            <p className="mt-2 text-[11px] text-muted-foreground leading-relaxed">
              Distributed as <span className="text-emerald-300 font-semibold">bonus tokens</span> to
              all stakers, on top of the 1M ${premiumSymbol} tokens allocated for the staking program.
            </p>
          </div>

          {/* 25% — Burn */}
          <div className="relative rounded-xl border border-orange-500/30 bg-orange-500/[0.04] p-5 text-center overflow-hidden">
            <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-orange-500/50 via-orange-400 to-orange-500/50" />
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-orange-500/10 ring-1 ring-orange-500/20">
              <svg className="h-6 w-6 text-orange-400" viewBox="0 0 24 24" fill="currentColor">
                <path d="M12 23c-4.97 0-9-3.58-9-8 0-3.07 2.1-6.13 4.5-8.25.34-.3.87-.05.87.41 0 1.58.89 3.07 2.13 3.84.2.12.45-.05.4-.28-.27-1.12-.2-2.36.3-3.72C12.07 4.63 14.2 2.44 16 1c.3-.24.74-.02.72.36-.1 1.88.42 3.72 1.53 5.14C19.88 8.56 21 10.86 21 13.5c0 5.28-4.03 9.5-9 9.5z" />
              </svg>
            </div>
            <p className="text-3xl font-extrabold text-orange-400 tabular-nums">
              25%
            </p>
            <p className="mt-1 text-sm font-bold text-foreground">
              Burned Forever
            </p>
            <p className="mt-2 text-[11px] text-muted-foreground leading-relaxed">
              Permanently removed from circulation, creating <span className="text-orange-300 font-semibold">deflationary pressure</span> and
              increasing the value of remaining ${premiumSymbol} tokens over time.
            </p>
          </div>

          {/* 25% — Team */}
          <div className="relative rounded-xl border border-blue-500/30 bg-blue-500/[0.04] p-5 text-center overflow-hidden">
            <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-blue-500/50 via-blue-400 to-blue-500/50" />
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-blue-500/10 ring-1 ring-blue-500/20">
              <svg className="h-6 w-6 text-blue-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
            </div>
            <p className="text-3xl font-extrabold text-blue-400 tabular-nums">
              25%
            </p>
            <p className="mt-1 text-sm font-bold text-foreground">
              Team & Development
            </p>
            <p className="mt-2 text-[11px] text-muted-foreground leading-relaxed">
              Funds ongoing <span className="text-blue-300 font-semibold">platform development</span>,
              infrastructure costs, and ensures the team can continue building and improving Nest.
            </p>
          </div>
        </div>
      </div>

      {/* ── Premium Bonus ── */}
      <div className="mt-5 rounded-xl border border-fuchsia-500/20 bg-fuchsia-500/[0.03] p-5">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-fuchsia-500/10 text-fuchsia-400 mt-0.5">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <div>
            <h3 className="text-sm font-bold text-foreground">
              Premium Staking Bonus
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              Premium users may receive
              <span className="font-bold text-fuchsia-300"> bonus staking rewards</span> on
              top of the standard distribution. Hold a premium subscription while staking
              to be eligible for enhanced reward multipliers and exclusive bonus pools.
            </p>
          </div>
        </div>
      </div>

      {/* ── Staking pool info ── */}
      <div className="mt-4 rounded-xl border border-violet-500/20 bg-violet-500/[0.03] p-6">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-400 mt-0.5">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 8v4l3 3" />
            </svg>
          </div>
          <div>
            <h3 className="text-sm font-bold text-foreground">
              Staking Rewards Pool
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              A total of <span className="font-bold text-violet-300">1,000,000 ${premiumSymbol}</span> tokens
              will be distributed over <span className="font-bold text-violet-300">4 years</span> following
              a halving schedule — the allocation is cut in half every 6 months, heavily rewarding early stakers.
              The more ${premiumSymbol} you stake, the bigger your share of the rewards.
              During this period, <span className="font-bold text-emerald-300">50% of platform fees</span> are
              added as bonus rewards on top of the token distribution.
              After the 4-year program ends, staking rewards transition to a <span className="font-bold text-violet-300">fee-only model</span>.
            </p>
          </div>
        </div>
      </div>

      {/* ── Halving schedule ── */}
      <div className="mt-4 rounded-xl border border-border/50 bg-card/60 p-5">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground/60">
            4-Year Halving Schedule
          </h3>
          <span className="text-[10px] tabular-nums text-muted-foreground/40">
            1,000,000 ${premiumSymbol} total
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          {[
            { period: "Months 1–6", amount: "500,000", year: "Year 1" },
            { period: "Months 7–12", amount: "250,000", year: "Year 1" },
            { period: "Months 13–18", amount: "125,000", year: "Year 2" },
            { period: "Months 19–24", amount: "62,500", year: "Year 2" },
            { period: "Months 25–30", amount: "31,250", year: "Year 3" },
            { period: "Months 31–36", amount: "15,625", year: "Year 3" },
            { period: "Months 37–42", amount: "7,813", year: "Year 4" },
            { period: "Months 43–48", amount: "3,906", year: "Year 4" },
          ].map((h, i) => (
            <div
              key={h.period}
              className="rounded-lg border border-border/40 bg-white/[0.02] p-2.5 text-center"
            >
              <p className="text-[9px] text-muted-foreground/40 mb-0.5">{h.period}</p>
              <p className="text-[13px] font-extrabold tabular-nums text-foreground">
                {h.amount}
              </p>
              <p className="text-[9px] text-muted-foreground/40">${premiumSymbol}</p>
              {i < 7 && (
                <p className="text-[8px] text-violet-400/50 mt-0.5 font-medium">
                  ÷2 →
                </p>
              )}
            </div>
          ))}
        </div>
        <p className="mt-3 text-[10px] text-muted-foreground/40 text-center">
          + 50% of platform fees added as bonus rewards each period
        </p>
      </div>

      {/* ── After Year 4 ── */}
      <div className="mt-4 rounded-xl border border-amber-500/20 bg-amber-500/[0.03] p-5">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-400 mt-0.5">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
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
          <div>
            <h3 className="text-sm font-bold text-foreground">
              After Year 4 — Fee-Only Model
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              Once the 1M token distribution is complete, staking transitions to a
              fully <span className="font-bold text-amber-300">sustainable fee-only model</span>.
              All platform fees will be split:
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2.5">
              <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-3 text-center">
                <p className="text-xl font-extrabold text-emerald-400">50%</p>
                <p className="text-[10px] font-semibold text-foreground mt-0.5">To Stakers</p>
                <p className="text-[9px] text-muted-foreground/50 mt-0.5">Distributed to stakers</p>
              </div>
              <div className="rounded-lg border border-orange-500/20 bg-orange-500/[0.04] p-3 text-center">
                <p className="text-xl font-extrabold text-orange-400">50%</p>
                <p className="text-[10px] font-semibold text-foreground mt-0.5">Burned</p>
                <p className="text-[9px] text-muted-foreground/50 mt-0.5">Permanently removed</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── How it works ── */}
      <div className="mt-6">
        <h2 className="text-center text-xs font-semibold uppercase tracking-widest text-muted-foreground/60 mb-4">
          How Staking Works
        </h2>
        <div className="space-y-3">
          {[
            {
              step: "1",
              title: `Acquire $${premiumSymbol}`,
              desc: `Buy $${premiumSymbol} tokens on the Robinhood Chain DEX or earn them through platform activities.`,
            },
            {
              step: "2",
              title: "Stake Your Tokens",
              desc: `Each whole $${premiumSymbol} token you hold counts toward your staking position. No complex setup required — simply hold $${premiumSymbol} to start earning.`,
            },
            {
              step: "3",
              title: "More Staked, Bigger Rewards",
              desc: `The more $${premiumSymbol} you stake, the larger your share of the reward distribution. Rewards are split proportionally across all stakers in the pool.`,
            },
          ].map((s) => (
            <div
              key={s.step}
              className="flex items-start gap-4 rounded-xl border border-border/50 bg-card/60 p-4 transition-colors hover:border-violet-500/20 hover:bg-violet-500/[0.02]"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-500/15 text-violet-400 text-sm font-bold">
                {s.step}
              </div>
              <div>
                <h3 className="text-sm font-bold text-foreground">{s.title}</h3>
                <p className="mt-0.5 text-xs text-muted-foreground leading-relaxed">
                  {s.desc}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>

    </div>
  );
}
