import Link from "next/link";

export function LandingNav() {
  return (
    <header className="relative z-20 mx-auto flex w-full max-w-6xl items-center justify-between px-5 py-5 sm:px-8">
      <Link href="/" className="group flex items-center gap-2.5">
        <span
          aria-hidden
          className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/15 ring-1 ring-primary/40 transition-transform duration-300 group-hover:scale-105"
        >
          {/* Nest mark — bowl + egg */}
          <svg
            className="h-4 w-4 text-primary"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <ellipse cx="12" cy="10" rx="3" ry="3.5" />
            <path d="M4 14c2 3 5 4.5 8 4.5s6-1.5 8-4.5" />
            <path d="M5.5 16.5c1.5 1.2 3.8 2 6.5 2s5-0.8 6.5-2" />
          </svg>
        </span>
        <span className="text-lg font-bold tracking-tight text-foreground">Nest</span>
      </Link>

      <nav className="absolute left-1/2 hidden -translate-x-1/2 items-center gap-5 text-sm text-muted-foreground md:flex lg:gap-7">
        <Link href="/screener" className="transition-colors hover:text-foreground">
          Screener
        </Link>
        <Link href="/swap" className="transition-colors hover:text-foreground">
          Swap
        </Link>
        <Link href="/nestmaps" className="transition-colors hover:text-foreground">
          Maps
        </Link>
        <Link href="/defi" className="transition-colors hover:text-foreground">
          Liquidity
        </Link>
        <Link href="/explorer" className="transition-colors hover:text-foreground">
          Explorer
        </Link>
        <Link href="/social" className="transition-colors hover:text-foreground">
          Social
        </Link>
        <Link href="/contactus" className="transition-colors hover:text-foreground">
          Contact
        </Link>
      </nav>

      <Link
        href="/screener"
        className="landing-cta-primary inline-flex items-center justify-center rounded-xl px-4 py-2 text-sm font-semibold text-primary-foreground"
      >
        Open App
      </Link>
    </header>
  );
}
