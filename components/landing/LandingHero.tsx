import Link from "next/link";
import { ProductMock } from "@/components/landing/ProductMock";

export function LandingHero() {
  return (
    <section className="relative mx-auto grid w-full max-w-6xl items-center gap-12 px-5 pb-16 pt-6 sm:px-8 lg:grid-cols-[1.05fr_0.95fr] lg:gap-10 lg:pb-24 lg:pt-10">
      <div className="landing-hero-copy relative z-10 max-w-xl">
        <h1 className="text-4xl font-bold leading-[1.08] tracking-tight text-foreground sm:text-5xl lg:text-[3.25rem]">
          <span className="block">Track Nest.</span>
          <span className="block text-foreground/70">Visit Nest.</span>
          <span className="block text-foreground/55">Trade Nest.</span>
          <span className="landing-gradient-text block">Build Nest.</span>
        </h1>

        <p className="mt-5 max-w-md text-base leading-relaxed text-muted-foreground sm:text-lg">
          Live markets, wallets, and swaps — all in one nest. We surface the
          signal; you decide where to land.
        </p>

        <p className="mt-3 text-sm font-semibold text-primary sm:text-[15px]">
          Feather your nest on Robinhood Chain and EVM.
        </p>

        <div className="mt-8 flex flex-wrap items-center gap-3">
          <Link
            href="/screener"
            className="landing-cta-primary inline-flex items-center justify-center rounded-xl px-6 py-3 text-sm font-semibold text-primary-foreground"
          >
            Open App
          </Link>
          <Link
            href="/my-nest"
            className="inline-flex items-center justify-center rounded-xl border border-border bg-secondary/40 px-5 py-3 text-sm font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-secondary"
          >
            Build your Nest
          </Link>
        </div>

        <p className="mt-4 text-xs text-muted-foreground/80">
          Informational tool · Not financial advice
        </p>
      </div>

      <div className="landing-hero-mock relative z-10 flex justify-center lg:justify-end">
        <ProductMock />
      </div>
    </section>
  );
}
