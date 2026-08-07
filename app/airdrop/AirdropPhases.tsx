"use client";

import { useState } from "react";

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

const PHASES = [
  { id: 1, label: "Phase 1" },
  { id: 2, label: "Phase 2" },
  { id: 3, label: "Phase 3" },
] as const;

export function AirdropPhases() {
  const [active, setActive] = useState(1);

  return (
    <div className="rounded-xl border border-sky-500/30 bg-gradient-to-b from-sky-500/[0.06] to-transparent p-6 text-left">
      {/* Status badge */}
      <div className="flex items-center gap-2 mb-3">
        <span className="relative flex h-2.5 w-2.5">
          <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-green-500" />
        </span>
        <span className="text-[10px] font-bold uppercase tracking-widest text-green-400">
          Active Airdrop
        </span>
      </div>

      <h2 className="text-lg font-extrabold text-foreground">
        Early DEX User Airdrop
      </h2>

      {/* Phase tabs */}
      <div className="mt-3 flex gap-1.5">
        {PHASES.map((phase) => (
          <button
            key={phase.id}
            onClick={() => setActive(phase.id)}
            className={`rounded-full px-3.5 py-1 text-[11px] font-bold transition-all ${
              active === phase.id
                ? "bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40"
                : "text-muted-foreground hover:text-foreground hover:bg-white/[0.04]"
            }`}
          >
            {phase.label}
          </button>
        ))}
      </div>

      {/* ── Phase 1 ── */}
      {active === 1 && (
        <div className="mt-4 animate-in fade-in duration-200">
          <p className="text-xs text-muted-foreground leading-relaxed max-w-lg">
            This is{" "}
            <span className="font-bold text-sky-300">Phase 1</span> of a
            3-part airdrop series. All wallets that interacted with the
            Robinhood Chain DEX before{" "}
            <span className="font-bold text-sky-300">February 10, 2026</span>{" "}
            are eligible to receive the following tokens:
          </p>

          <div className="mt-4 grid grid-cols-3 gap-3">
            <div className="rounded-lg border border-violet-500/20 bg-violet-500/[0.05] p-3 text-center">
              <p className="text-lg font-extrabold text-violet-400 tabular-nums">
                75K
              </p>
              <p className="text-[10px] font-bold text-foreground mt-0.5">
                ${premiumSymbol}
              </p>
            </div>
            <div className="rounded-lg border border-amber-500/20 bg-amber-500/[0.05] p-3 text-center">
              <p className="text-lg font-extrabold text-amber-400 tabular-nums">
                500K
              </p>
              <p className="text-[10px] font-bold text-foreground mt-0.5">
                $GDOG
              </p>
            </div>
            <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.05] p-3 text-center">
              <p className="text-lg font-extrabold text-emerald-400 tabular-nums">
                10K
              </p>
              <p className="text-[10px] font-bold text-foreground mt-0.5">
                $BENE
              </p>
            </div>
          </div>

          <p className="mt-3 text-[10px] text-muted-foreground/50 leading-relaxed">
            These totals will be split evenly across all eligible wallets.
            Tokens will be distributed directly — no claim action required. The
            exact date of the airdrop is TBD. Phases 2 and 3 will follow with
            additional eligibility criteria and token rewards — details will be
            announced on this page.
          </p>
          <p className="mt-2 text-[10px] text-sky-300/60 leading-relaxed">
            Interested in adding your project&apos;s tokens to the airdrop?
            Reach out to the ${premiumSymbol} team to get involved.
          </p>
        </div>
      )}

      {/* ── Phase 2 ── */}
      {active === 2 && (
        <div className="mt-4 animate-in fade-in duration-200">
          <p className="text-xs text-muted-foreground leading-relaxed max-w-lg">
            <span className="font-bold text-sky-300">Phase 2</span> rewards
            loyal DEX users and ${premiumSymbol} holders. To qualify you must meet{" "}
            <span className="font-bold text-foreground">both</span> criteria:
          </p>

          <div className="mt-4 space-y-2.5">
            {/* Requirement 1 */}
            <div className="flex items-start gap-3 rounded-lg border border-sky-500/20 bg-sky-500/[0.04] p-3.5">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-sky-500/15 text-sky-400 text-[11px] font-bold mt-0.5">
                1
              </div>
              <div>
                <p className="text-xs font-bold text-foreground">
                  DEX Trading Activity
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground leading-relaxed">
                  Must have completed at least one trade on the Robinhood Chain DEX by{" "}
                  <span className="font-bold text-sky-300">[date TBD]</span>.
                </p>
              </div>
            </div>

            {/* Requirement 2 */}
            <div className="flex items-start gap-3 rounded-lg border border-violet-500/20 bg-violet-500/[0.04] p-3.5">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-violet-500/15 text-violet-400 text-[11px] font-bold mt-0.5">
                2
              </div>
              <div>
                <p className="text-xs font-bold text-foreground">
                  ${premiumSymbol} Holding Requirement
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground leading-relaxed">
                  Must have held at least{" "}
                  <span className="font-bold text-violet-300">
                    [amount TBD] ${premiumSymbol}
                  </span>{" "}
                  from{" "}
                  <span className="font-bold text-sky-300">[start date TBD]</span>{" "}
                  to{" "}
                  <span className="font-bold text-sky-300">[end date TBD]</span>.
                </p>
              </div>
            </div>
          </div>

          <p className="mt-3 text-[10px] text-muted-foreground/50 leading-relaxed">
            Exact dates, token amounts, and reward totals for Phase 2 will be
            announced closer to launch. Stay tuned.
          </p>
        </div>
      )}

      {/* ── Phase 3 ── */}
      {active === 3 && (
        <div className="mt-4 animate-in fade-in duration-200">
          <div className="flex flex-col items-center py-8">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-sky-500/10 ring-1 ring-sky-500/20 mb-4">
              <svg
                className="h-7 w-7 text-sky-400/60"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v4l3 3" />
              </svg>
            </div>
            <p className="text-sm font-bold text-foreground">
              Phase 3 — To Be Announced
            </p>
            <p className="mt-1.5 text-xs text-muted-foreground/60 max-w-xs text-center leading-relaxed">
              Details for Phase 3 including eligibility criteria, token rewards,
              and timeline will be revealed after Phase 2 concludes.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
