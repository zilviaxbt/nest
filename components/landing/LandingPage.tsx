import Link from "next/link";
import { LandingNav } from "@/components/landing/LandingNav";
import { LandingHero } from "@/components/landing/LandingHero";
import { LandingFeatures } from "@/components/landing/LandingFeatures";
import { LandingFooter } from "@/components/landing/LandingFooter";
import {
  fetchLandingStats,
  formatStatCount,
} from "@/lib/landing/fetch-stats";

const FALLBACK_STATS = [
  { value: "Live", label: "DEX screener" },
  { value: "EVM", label: "Multi-chain ready" },
  { value: "1 nest", label: "Screen · track · trade" },
  { value: "0%", label: "Custodial risk" },
] as const;

export async function LandingPage() {
  const live = await fetchLandingStats();
  const stats = live
    ? [
        { value: formatStatCount(live.pairs), label: "Pools indexed" },
        { value: formatStatCount(live.tokens), label: "Tokens tracked" },
        { value: formatStatCount(live.swaps), label: "Swaps indexed" },
        { value: "0%", label: "Custodial risk" },
      ]
    : FALLBACK_STATS;

  return (
    <div className="landing-page relative min-h-screen overflow-x-hidden bg-background text-foreground">
      {/* Atmosphere — soft glows only, no watermark mark */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        <div className="absolute left-1/2 top-[-20%] h-[70vh] w-[90vw] -translate-x-1/2 rounded-full bg-primary/[0.07] blur-[100px]" />
        <div className="absolute right-[-10%] top-[30%] h-[40vh] w-[40vw] rounded-full bg-primary/[0.05] blur-[80px]" />
        <div className="absolute bottom-0 left-[-15%] h-[35vh] w-[45vw] rounded-full bg-[hsl(225_40%_20%/0.35)] blur-[90px]" />
      </div>

      <LandingNav />
      <LandingHero />
      <LandingFeatures />

      <section className="relative border-t border-border/50 py-16 sm:py-24">
        <div className="mx-auto max-w-6xl px-5 sm:px-8">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
            {stats.map((stat) => (
              <div
                key={stat.label}
                className="rounded-2xl border border-border/60 bg-card/40 px-4 py-6 text-center backdrop-blur-sm"
              >
                <p className="landing-gradient-text text-2xl font-bold tracking-tight sm:text-3xl">
                  {stat.value}
                </p>
                <p className="mt-2 text-xs text-muted-foreground sm:text-sm">
                  {stat.label}
                </p>
              </div>
            ))}
          </div>

          <div className="relative mt-6 overflow-hidden rounded-3xl border border-border/70 bg-card/50 px-6 py-14 text-center shadow-2xl shadow-black/20 backdrop-blur-md sm:mt-8 sm:px-12 sm:py-16">
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-gradient-to-b from-primary/[0.06] to-transparent"
            />
            <div className="relative">
              <h2 className="text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
                Ready to build your nest?
              </h2>
              <p className="mx-auto mt-3 max-w-md text-muted-foreground">
                Bring your own wallet — no deposits required. We&apos;re live.
              </p>
              <Link
                href="/screener"
                className="landing-cta-primary mt-8 inline-flex items-center justify-center rounded-xl px-8 py-3.5 text-sm font-semibold text-primary-foreground"
              >
                Open App
              </Link>
            </div>
          </div>
        </div>
      </section>

      <LandingFooter />
    </div>
  );
}
