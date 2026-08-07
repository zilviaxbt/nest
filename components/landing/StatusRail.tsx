import Link from "next/link";
import { LandingTape } from "@/components/landing/LandingTape";
import { NestMark } from "@/components/landing/NestMark";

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
          <Link href="/" className="flex items-center gap-2.5">
            <span
              aria-hidden
              className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/15 ring-1 ring-primary/40"
            >
              <NestMark className="h-4 w-4 text-primary" />
            </span>
            <span className="text-base font-bold tracking-tight text-foreground">
              Nest
            </span>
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

      <LandingTape />
    </header>
  );
}
