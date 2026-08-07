import Link from "next/link";
import { SectionKicker } from "@/components/landing/SectionKicker";

/** "05 / THE PROVERB, REVISED" — the one-basket close. */
export function OneBasketCta() {
  return (
    <section className="mx-auto max-w-4xl px-5 py-24 sm:px-8 sm:py-28">
      <SectionKicker num="05" title="THE PROVERB, REVISED" className="justify-center" />
      <div className="relative mt-6 overflow-hidden rounded-2xl border border-primary/25 bg-card px-6 py-16 text-center sm:px-12 sm:py-20">
        <div aria-hidden className="pointer-events-none absolute inset-0">
          <div className="absolute -bottom-40 left-1/2 h-[420px] w-[420px] -translate-x-1/2 rounded-full bg-primary/10 blur-[100px]" />
          <svg
            className="absolute -bottom-24 left-1/2 h-auto w-[320px] -translate-x-1/2"
            viewBox="0 0 24 20"
            fill="none"
            strokeWidth="0.6"
          >
            <path
              d="M2 9c2.5 4 6 6 10 6s7.5-2 10-6"
              stroke="hsl(var(--primary)/0.12)"
            />
            <path
              d="M4 12.5c2 1.8 4.9 2.8 8 2.8s6-1 8-2.8"
              stroke="hsl(var(--primary)/0.12)"
            />
            <ellipse cx="9.5" cy="10.6" rx="1.6" ry="2" stroke="hsl(var(--primary)/0.25)" />
            <ellipse cx="12.4" cy="11" rx="1.6" ry="2" stroke="hsl(var(--primary)/0.25)" />
            <ellipse cx="14.9" cy="10.4" rx="1.5" ry="1.9" stroke="hsl(var(--primary)/0.25)" />
          </svg>
        </div>

        <div className="relative">
          <h2 className="mx-auto max-w-2xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl lg:text-5xl">
            Sometimes you{" "}
            <span className="relative inline-block">
              <span className="landing-gradient-text">SHOULD</span>
              <svg
                aria-hidden
                className="landing-squiggle absolute -bottom-1.5 left-0 right-0 h-2 w-full"
                viewBox="0 0 120 8"
                preserveAspectRatio="none"
              >
                <path
                  d="M2 5 Q 12 1, 24 5 T 48 5 T 72 5 T 96 5 T 118 5"
                  stroke="hsl(var(--primary))"
                  strokeWidth="2"
                  fill="none"
                />
              </svg>
            </span>{" "}
            keep all your eggs in one basket.
          </h2>
          <p className="mx-auto mt-4 max-w-md text-muted-foreground">
            Six tools. One login. Zero tabs.
          </p>
          {/* Button grammar, lg size; the primary keeps .landing-cta-primary —
              the documented marketing-only shadow exception (globals.css). */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/screener"
              className="landing-cta-primary inline-flex h-11 items-center justify-center rounded px-6 text-[14px] font-semibold text-primary-foreground active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Open app
            </Link>
            <Link
              href="/explorer"
              className="inline-flex h-11 items-center justify-center rounded border border-border bg-secondary/50 px-6 text-[14px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Explore the chain first
            </Link>
          </div>
          <p className="mt-6 font-mono text-[10px] tracking-widest text-muted-foreground">
            FREE TO USE · NON-CUSTODIAL · YOUR KEYS, YOUR EGGS
          </p>
        </div>
      </div>
    </section>
  );
}
