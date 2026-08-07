import { AirdropPhases } from "./AirdropPhases";

export const metadata = {
  title: "Air Drop | Nest",
};

export default function AirdropPage() {
  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      {/* ── Header ── */}
      <div className="rounded-2xl border border-sky-500/15 bg-gradient-to-b from-sky-500/[0.04] to-transparent p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-3">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-sky-500/10 ring-1 ring-sky-500/25 shadow-[0_0_30px_rgba(14,165,233,0.08)]">
            <svg
              className="h-6 w-6 text-sky-400 drop-shadow-[0_0_6px_rgba(14,165,233,0.5)]"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 2C6.5 2 2 6.5 2 12h20c0-5.5-4.5-10-10-10z" />
              <path d="M12 2v10" />
              <path d="M2 12c0 0 3-3 10-3s10 3 10 3" />
              <path d="M12 12l-4 10" />
              <path d="M12 12l4 10" />
              <rect x="8" y="20" width="8" height="2" rx="1" />
            </svg>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-sky-400 to-blue-400">
                Air Drop
              </h1>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 text-[10px] font-bold text-sky-300">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-sky-500" />
                </span>
                Coming Soon
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground/60">Robinhood Chain ecosystem airdrops</p>
          </div>
        </div>

        <p className="text-sm text-muted-foreground leading-relaxed max-w-xl">
          Discover and track active and upcoming airdrops across the Robinhood Chain
          ecosystem. Never miss free tokens again.
        </p>

        {/* Feature pills — compact inline */}
        <div className="mt-4 grid gap-2.5 sm:grid-cols-3">
          {[
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                  <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                </svg>
              ),
              title: "Drop Alerts",
              desc: "Get notified when new airdrops are announced.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 12l2 2 4-4" />
                  <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              ),
              title: "Eligibility Checker",
              desc: "Check which airdrops you qualify for.",
            },
            {
              icon: (
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 3v18h18" />
                  <path d="M7 16l4-8 4 5 5-9" />
                </svg>
              ),
              title: "Drop Calendar",
              desc: "Timeline of all past, active, and upcoming drops.",
            },
          ].map((f) => (
            <div
              key={f.title}
              className="group flex items-start gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5 transition-colors hover:border-sky-500/20 hover:bg-sky-500/[0.03]"
            >
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-sky-500/10 text-sky-400 group-hover:bg-sky-500/15 transition-colors mt-0.5">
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
      </div>

      {/* ── Active Airdrop Announcement (togglable phases) ── */}
      <div className="mt-5">
        <AirdropPhases />
      </div>

      {/* ── Premium Airdrops ── */}
      <div className="mt-4 rounded-xl border border-fuchsia-500/20 bg-fuchsia-500/[0.03] p-5 text-left">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-fuchsia-500/10 text-fuchsia-400 mt-0.5">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <div>
            <h3 className="text-sm font-bold text-foreground">
              Premium Airdrop Bonus
            </h3>
            <p className="mt-1.5 text-xs text-muted-foreground leading-relaxed">
              Premium users may receive
              <span className="font-bold text-fuchsia-300"> additional airdrops</span> beyond
              the standard distributions. Hold a premium subscription to be eligible for
              exclusive bonus drops reserved for premium members.
            </p>
          </div>
        </div>
      </div>

      {/* Coming soon note */}
      <p className="mt-4 text-center text-[10px] text-muted-foreground/40 leading-relaxed">
        Full airdrop tracking is currently in development. Stay tuned for a complete hub for Robinhood Chain ecosystem airdrops.
      </p>
    </div>
  );
}
