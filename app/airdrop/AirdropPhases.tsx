"use client";

import { useState } from "react";

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

const PHASES = [
  { id: 1, label: "Phase 1" },
  { id: 2, label: "Phase 2" },
  { id: 3, label: "Phase 3" },
] as const;

/**
 * Togglable phase announcement for the airdrop page. Aurora grammar: the
 * phase switcher is a control-level segmented control, the live status is a
 * static egg-dot instrument (nothing pulses — docs/AURORA.md → Motion table),
 * and tab changes snap. The phase-selection flow is byte-identical.
 */
export function AirdropPhases() {
  const [active, setActive] = useState(1);

  return (
    <div className="rounded border border-border bg-card p-5 text-left">
      {/* Status — egg-dot instrument: filled = live, never animated. */}
      <div className="mb-3 flex items-center gap-2">
        <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-success" />
        <span className="terminal-title text-success">Active airdrop</span>
      </div>

      <h2 className="text-[16px] font-semibold text-foreground">
        Early DEX User Airdrop
      </h2>

      {/* Phase segmented control */}
      <div className="mt-3 inline-flex gap-0.5 rounded border border-border p-0.5">
        {PHASES.map((phase) => (
          <button
            key={phase.id}
            onClick={() => setActive(phase.id)}
            className={`h-7 rounded px-3 text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              active === phase.id
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {phase.label}
          </button>
        ))}
      </div>

      {/* ── Phase 1 ── */}
      {active === 1 && (
        <div className="mt-4">
          <p className="max-w-lg text-xs leading-relaxed text-muted-foreground">
            This is{" "}
            <span className="font-semibold text-foreground">Phase 1</span> of a
            3-part airdrop series. All wallets that interacted with the
            Robinhood Chain DEX before{" "}
            <span className="font-semibold text-foreground">February 10, 2026</span>{" "}
            are eligible to receive the following tokens:
          </p>

          <div className="mt-4 grid grid-cols-3 gap-3">
            {[
              { amount: "75K", symbol: `$${premiumSymbol}` },
              // Partner allocations TBA (owner ruling 2026-08-22): announced
              // closer to launch; amounts and tickers land here when confirmed.
              { amount: "TBA", symbol: "Partner token" },
              { amount: "TBA", symbol: "Partner token" },
            ].map((drop, i) => (
              <div
                key={`${drop.symbol}-${i}`}
                className="rounded border border-border bg-card/60 p-3 text-center"
              >
                <p className="num text-lg font-semibold text-foreground">{drop.amount}</p>
                <p className="mt-0.5 font-mono text-[10px] font-semibold text-muted-foreground">
                  {drop.symbol}
                </p>
              </div>
            ))}
          </div>

          <p className="mt-3 text-[10px] leading-relaxed text-muted-foreground/70">
            These totals will be split evenly across all eligible wallets.
            Tokens will be distributed directly — no claim action required. The
            exact date of the airdrop is TBD. Phases 2 and 3 will follow with
            additional eligibility criteria and token rewards — details will be
            announced on this page.
          </p>
          <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
            Interested in adding your project&apos;s tokens to the airdrop?
            Reach out to the ${premiumSymbol} team to get involved.
          </p>
        </div>
      )}

      {/* ── Phase 2 ── */}
      {active === 2 && (
        <div className="mt-4">
          <p className="max-w-lg text-xs leading-relaxed text-muted-foreground">
            <span className="font-semibold text-foreground">Phase 2</span> rewards
            loyal DEX users and ${premiumSymbol} holders. To qualify you must meet{" "}
            <span className="font-semibold text-foreground">both</span> criteria:
          </p>

          <div className="mt-4 space-y-2.5">
            {/* Requirement 1 */}
            <div className="flex items-start gap-3 rounded border border-border bg-card/60 p-3.5">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded bg-primary/10 font-mono text-[11px] font-semibold text-primary">
                1
              </div>
              <div>
                <p className="text-xs font-semibold text-foreground">
                  DEX trading activity
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  Must have completed at least one trade on the Robinhood Chain DEX by{" "}
                  <span className="font-semibold text-foreground">[date TBD]</span>.
                </p>
              </div>
            </div>

            {/* Requirement 2 */}
            <div className="flex items-start gap-3 rounded border border-border bg-card/60 p-3.5">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded bg-primary/10 font-mono text-[11px] font-semibold text-primary">
                2
              </div>
              <div>
                <p className="text-xs font-semibold text-foreground">
                  ${premiumSymbol} holding requirement
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  Must have held at least{" "}
                  <span className="font-semibold text-foreground">
                    [amount TBD] ${premiumSymbol}
                  </span>{" "}
                  from{" "}
                  <span className="font-semibold text-foreground">[start date TBD]</span>{" "}
                  to{" "}
                  <span className="font-semibold text-foreground">[end date TBD]</span>.
                </p>
              </div>
            </div>
          </div>

          <p className="mt-3 text-[10px] leading-relaxed text-muted-foreground/70">
            Exact dates, token amounts, and reward totals for Phase 2 will be
            announced closer to launch. Stay tuned.
          </p>
        </div>
      )}

      {/* ── Phase 3 ── */}
      {active === 3 && (
        <div className="mt-4">
          <div className="flex flex-col items-center py-8">
            <div className="mb-4 flex h-10 w-10 items-center justify-center rounded bg-primary/10 text-primary">
              <svg
                className="h-5 w-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v4l3 3" />
              </svg>
            </div>
            <p className="text-sm font-semibold text-foreground">
              Phase 3 — to be announced
            </p>
            <p className="mt-1.5 max-w-xs text-center text-xs leading-relaxed text-muted-foreground">
              Details for Phase 3 including eligibility criteria, token rewards,
              and timeline will be revealed after Phase 2 concludes.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
