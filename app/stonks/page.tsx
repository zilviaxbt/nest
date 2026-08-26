/**
 * Stonks — placeholder (owner, 2026-08-26). The eventual page compares
 * tokenized stocks / RWAs that trade 24/7 against their real-world
 * counterparts that close, and tries to predict openings; users will predict
 * market opens and post per-coin theses, tied into the social system. Nothing
 * is built yet — this route exists so the sidebar seat, the palette entry,
 * and the URL are stable before the work starts.
 */

export const metadata = {
  title: "Stonks | Nest",
  description:
    "Tokenized stocks and RWAs that never close, against the markets that do.",
};

export default function StonksPage() {
  return (
    <div className="page-enter space-y-4">
      <section className="space-y-1">
        <h1 className="terminal-title text-foreground">Stonks</h1>
        <p className="text-[11px] text-muted-foreground">
          Tokenized stocks and real-world assets trade here around the clock —
          their counterparts close every day.
        </p>
      </section>

      <section className="rounded border border-border bg-card px-6 py-10 text-center">
        <p className="text-sm font-semibold text-foreground">Under construction</p>
        <p className="mx-auto mt-2 max-w-md text-xs leading-relaxed text-muted-foreground/70">
          This page will track 24/7 tokenized equities against the markets that
          sleep, watch the gap build while the floor is closed, and let you call
          the open — predictions and theses, on your Nest profile, scored
          against what actually happens.
        </p>
      </section>
    </div>
  );
}
