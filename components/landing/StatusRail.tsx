import Link from "next/link";
import { NestWordmark } from "@/components/brand/NestWordmark";
import { LandingTape } from "@/components/landing/LandingTape";

const NAV_LINKS = [
  { label: "Screener", href: "/screener" },
  { label: "Swap", href: "/swap" },
  { label: "Maps", href: "/nestmaps" },
  { label: "Explorer", href: "/explorer" },
  { label: "DeFi", href: "/defi" },
  { label: "Social", href: "/social" },
] as const;

/**
 * Terminal chrome: nav bar + the live tape. The nav row stays RSC; the
 * ticker row is the LandingTape client island — the literal Tape organism
 * the app shell mounts (Wave 6 surgical move 1), with the PAUSE control
 * and the deterministic-placeholder hydration contract preserved.
 */
export function StatusRail() {
  return (
    <header className="relative z-20">
      <div className="h-14 border-b border-border bg-background">
        <div className="flex h-full items-center justify-between px-5 lg:px-8">
          {/* aria-label is load-bearing now: the wordmark beside the mark is a
              picture of a word, and the mark's alt is empty, so without this
              the link would announce as its bare href. */}
          <Link href="/" aria-label="Nest home" className="flex items-center gap-2">
            {/* The same static mark the app shell's sidebar carries, so the
                landing and the product open with one logo.
                eslint-disable-next-line @next/next/no-img-element -- local
                static mark; the optimizer buys nothing for a 36px chrome asset */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/brand/nest-glyph-128.png"
              alt=""
              width={32}
              height={32}
              className="h-8 w-8 max-w-none shrink-0"
            />
            {/* Matches the app sidebar's brand pair verbatim (Sidebar
                RailBrand): 32px mark, 24px semibold wordmark in the brand
                colour. The landing and the product open with one lockup —
                change both together. */}
            <NestWordmark className="h-[18px] text-primary" />
            <span className="hidden rounded border border-border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground sm:inline-flex">
              V2 · RH CHAIN + EVM
            </span>
          </Link>

          <nav className="hidden items-center gap-5 text-sm text-muted-foreground md:flex lg:gap-6">
            {NAV_LINKS.map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className="transition-colors hover:text-foreground"
              >
                {l.label}
              </Link>
            ))}
          </nav>

          {/* Button grammar, default size; .landing-cta-primary carries the
              documented marketing-only shadow exception (globals.css). */}
          <Link
            href="/screener"
            className="landing-cta-primary inline-flex h-9 items-center justify-center rounded px-4 text-[13px] font-semibold text-primary-foreground active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Open app
          </Link>
        </div>
      </div>

      {/* Mobile: the section links stay reachable (owner ask 2026-08-21) --
          the desktop set minus DeFi, per the owner's list, in a slim second
          row under the bar. flex-wrap honours the "two rows if needed"
          allowance on very narrow screens; at md+ the top-row nav owns this
          and the row hides. */}
      <nav
        aria-label="Landing sections"
        className="flex flex-wrap items-center justify-center gap-x-6 gap-y-1.5 border-b border-border bg-background px-4 py-2.5 md:hidden"
      >
        {NAV_LINKS.filter((l) => l.label !== "DeFi").map((l) => (
          <Link
            key={l.href}
            href={l.href}
            className="text-[13px] text-muted-foreground transition-colors hover:text-foreground"
          >
            {l.label}
          </Link>
        ))}
      </nav>

      <LandingTape />
    </header>
  );
}
