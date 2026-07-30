const FEATURES = [
  {
    label: "I / SCREEN",
    title: "Sees every market move",
    body: "Live DEX pairs, new launches, and top movers — refreshed as the chain moves.",
    points: ["Hot pairs & gainers", "New launch radar", "Multi-chart views"],
  },
  {
    label: "II / TRACK",
    title: "Keeps your nest organized",
    body: "Favorites, portfolio, and personal dashboards so you can watch what matters.",
    points: ["My Nest dashboard", "Watchlist & alerts", "Wallet tracking"],
  },
  {
    label: "III / EXPLORE",
    title: "Goes deeper when you need it",
    body: "Explorer, nest maps, and bridge monitors for the full on-chain picture.",
    points: ["Block explorer", "Relationship maps", "Bridge monitor"],
  },
] as const;

export function LandingFeatures() {
  return (
    <section className="relative border-t border-border/50 bg-background/40 py-20 sm:py-24">
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-primary">
          Built to surface
        </p>
        <h2 className="mt-3 max-w-lg text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
          Chain intelligence that stays with you.
        </h2>
        <p className="mt-3 max-w-xl text-muted-foreground">
          Most tools stop at a table. Nest connects screening, tracking, and
          execution in one nest.
        </p>

        <div className="mt-12 grid gap-8 md:grid-cols-3">
          {FEATURES.map((f) => (
            <article key={f.label} className="landing-feature">
              <p className="text-xs font-semibold tracking-wider text-primary/80">
                {f.label}
              </p>
              <h3 className="mt-2 text-lg font-bold text-foreground">{f.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                {f.body}
              </p>
              <ul className="mt-4 space-y-1.5 text-sm text-muted-foreground">
                {f.points.map((p) => (
                  <li key={p} className="flex gap-2">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-primary" />
                    {p}
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
