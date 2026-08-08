import { AirdropPhases } from "./AirdropPhases";

export const metadata = {
  title: "Air Drop | Nest",
};

/**
 * Air Drop — Aurora Wave 5 EARN surface (docs/AURORA.md → Rollout waves).
 * Grammar pass: Earn breadcrumb, solid surface, token-only chrome, no
 * pulsing dots / gradient text / glow. The phase announcement flow
 * (AirdropPhases) keeps its exact toggle behavior.
 */
export default function AirdropPage() {
  return (
    <div data-surface="solid" className="page-enter mx-auto max-w-4xl space-y-4">
      {/* No page title: the app header's breadcrumb already says EARN /
          AIRDROP. The status chip rides the description line instead. */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="min-w-0 max-w-xl text-[13px] leading-relaxed text-muted-foreground">
          Discover and track active and upcoming airdrops across the Robinhood Chain
          ecosystem. Never miss free tokens again.
        </p>
        <div className="flex shrink-0 items-center gap-3">
          <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-muted-foreground">
            Coming soon
          </span>
        </div>
      </div>

      {/* Feature cards — L1 panels, hairline borders, primary-tinted icon tiles */}
      <div className="grid gap-3 sm:grid-cols-3">
        {[
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
              </svg>
            ),
            title: "Drop alerts",
            desc: "Get notified when new airdrops are announced.",
          },
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 12l2 2 4-4" />
                <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            ),
            title: "Eligibility checker",
            desc: "Check which airdrops you qualify for.",
          },
          {
            icon: (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 3v18h18" />
                <path d="M7 16l4-8 4 5 5-9" />
              </svg>
            ),
            title: "Drop calendar",
            desc: "Timeline of all past, active, and upcoming drops.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="flex items-start gap-3 rounded border border-border bg-card p-3.5 transition-colors duration-150 hover:border-foreground/25"
          >
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded bg-primary/10 text-primary">
              {f.icon}
            </div>
            <div className="min-w-0">
              <h3 className="text-[12px] font-semibold text-foreground">{f.title}</h3>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{f.desc}</p>
            </div>
          </div>
        ))}
      </div>

      {/* ── Active airdrop announcement (togglable phases) ── */}
      <AirdropPhases />

      {/* ── Premium airdrops ── */}
      <div className="rounded border border-border bg-card p-5">
        <div className="flex items-start gap-4">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded bg-primary/10 text-primary">
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </div>
          <div>
            <h3 className="text-[13px] font-semibold text-foreground">Premium airdrop bonus</h3>
            <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
              Premium users may receive
              <span className="font-semibold text-foreground"> additional airdrops</span> beyond
              the standard distributions. Hold a premium subscription to be eligible for
              exclusive bonus drops reserved for premium members.
            </p>
          </div>
        </div>
      </div>

      {/* Coming soon note */}
      <p className="max-w-md text-[12px] text-muted-foreground/70">
        Full airdrop tracking is currently in development. Stay tuned for a
        complete hub for Robinhood Chain ecosystem airdrops.
      </p>
    </div>
  );
}
