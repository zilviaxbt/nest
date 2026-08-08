import Image from "next/image";
import Link from "next/link";
import { SectionKicker } from "@/components/landing/SectionKicker";

/** "05 / THE PROVERB, REVISED" — the one-basket close. */
export function OneBasketCta() {
  return (
    <section className="mx-auto max-w-4xl px-5 py-24 sm:px-8 sm:py-28">
      <SectionKicker num="05" title="THE PROVERB, REVISED" className="justify-center" />
      <div className="relative mt-6 overflow-hidden rounded-2xl border border-primary/25 bg-card px-6 py-16 text-center sm:px-12 sm:py-20">
        {/* Soft brand glow only — the bowl-and-three-eggs line drawing that
            used to sit here was removed at the owner's call. */}
        <div aria-hidden className="pointer-events-none absolute inset-0">
          <div className="absolute -bottom-40 left-1/2 h-[420px] w-[420px] -translate-x-1/2 rounded-full bg-primary/10 blur-[100px]" />
        </div>

        <div className="relative">
          {/* The break is authored, not left to the browser: "should" is the
              emphasis of the sentence, and reflow kept stranding it at the head
              of a line where it read as a stray label. Ending the first line on
              it puts the stress where the eye already stops, and the payoff gets
              a line of its own. Each half still wraps internally if it must. */}
          <h2 className="mx-auto max-w-3xl text-balance text-3xl font-bold tracking-tight text-foreground sm:text-4xl lg:text-5xl">
            <span className="block">
              because sometimes you{" "}
              <span className="landing-gradient-text">should</span>
            </span>
            <span className="block">keep all your eggs in one basket.</span>
          </h2>
          <p className="mx-auto mt-4 max-w-md text-muted-foreground">
            Endless tools. One login. Zero tabs.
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
            FREE TO USE · NON-CUSTODIAL · YOUR KEYS, YOUR NEST
          </p>
          {/* Brand sign-off closing the card. Decorative — the wordmark and the
              home link already sit in the rail above and the footer below, so
              this carries no alt text and is not a second tab stop.

              next/image here, unlike the raw <img> the rails use: at 128px the
              128px-native asset would resample soft on a 2x display, so this
              draws from the 1024px master and lets the optimizer emit a
              correctly-sized, DPR-aware WebP instead of shipping 331KB. */}
          <Image
            src="/brand/nest-glyph.png"
            alt=""
            aria-hidden
            width={128}
            height={128}
            className="mx-auto mt-8 h-32 w-32"
          />
        </div>
      </div>
    </section>
  );
}
