export const metadata = {
  title: "Air Drop | MoonWatcher",
};

export default function AirdropPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-20 text-center">
      {/* Parachute icon */}
      <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-sky-500/10 ring-1 ring-sky-500/30 shadow-[0_0_40px_rgba(14,165,233,0.1)]">
        <svg
          className="h-10 w-10 text-sky-400 drop-shadow-[0_0_8px_rgba(14,165,233,0.5)]"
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

      <h1 className="text-3xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-sky-400 to-blue-400">
        Air Drop
      </h1>
      <p className="mt-3 text-sm text-muted-foreground max-w-md mx-auto leading-relaxed">
        Discover and track active and upcoming airdrops across the GalaChain
        ecosystem. Never miss free tokens again.
      </p>

      {/* Feature cards */}
      <div className="mt-10 grid gap-4 sm:grid-cols-3">
        {[
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
              </svg>
            ),
            title: "Drop Alerts",
            desc: "Get notified when new airdrops are announced so you can claim before they expire.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 12l2 2 4-4" />
                <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            ),
            title: "Eligibility Checker",
            desc: "Connect your wallet to instantly check which upcoming airdrops you qualify for.",
          },
          {
            icon: (
              <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 3v18h18" />
                <path d="M7 16l4-8 4 5 5-9" />
              </svg>
            ),
            title: "Drop Calendar",
            desc: "A timeline of all past, active, and upcoming airdrops with claim deadlines and requirements.",
          },
        ].map((f) => (
          <div
            key={f.title}
            className="rounded-xl border border-border/60 bg-card/60 p-5 text-left transition-colors hover:border-sky-500/30 hover:bg-sky-500/[0.04]"
          >
            <div className="mb-3 inline-flex h-9 w-9 items-center justify-center rounded-lg bg-sky-500/10 text-sky-400">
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
        <div className="inline-flex items-center gap-2 rounded-full border border-sky-500/30 bg-sky-500/10 px-5 py-2 text-sm font-bold text-sky-300 shadow-[0_0_20px_rgba(14,165,233,0.1)]">
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-75" />
            <span className="relative inline-flex rounded-full h-2 w-2 bg-sky-500" />
          </span>
          Coming Soon
        </div>
        <p className="text-xs text-muted-foreground/60 max-w-sm">
          Air Drop tracking is currently in development. Stay tuned for a
          complete hub for GalaChain ecosystem airdrops.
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
