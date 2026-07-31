import Link from "next/link";

export function LandingFooter() {
  return (
    <footer className="border-t border-border/50 py-10">
      <div className="mx-auto flex max-w-6xl flex-col gap-8 px-5 sm:flex-row sm:items-start sm:justify-between sm:px-8">
        <div>
          <p className="text-lg font-bold text-foreground">Nest</p>
          <p className="mt-2 max-w-xs text-sm text-muted-foreground">
            Blockchain analytics for Robinhood Chain and EVM — screen, track,
            and trade from one place.
          </p>
        </div>

        <div className="flex flex-wrap gap-10 text-sm">
          <div>
            <p className="font-semibold text-foreground">Product</p>
            <ul className="mt-2 space-y-1.5 text-muted-foreground">
              <li>
                <Link href="/screener" className="hover:text-foreground">
                  App
                </Link>
              </li>
              <li>
                <Link href="/explorer" className="hover:text-foreground">
                  Explorer
                </Link>
              </li>
              <li>
                <Link href="/my-nest" className="hover:text-foreground">
                  My Nest
                </Link>
              </li>
              <li>
                <Link href="/social" className="hover:text-foreground">
                  Social
                </Link>
              </li>
            </ul>
          </div>
          <div>
            <p className="font-semibold text-foreground">Legal</p>
            <ul className="mt-2 space-y-1.5 text-muted-foreground">
              <li>
                <Link href="/terms" className="hover:text-foreground">
                  Terms
                </Link>
              </li>
              <li>
                <Link href="/contactus" className="hover:text-foreground">
                  Contact
                </Link>
              </li>
            </ul>
          </div>
        </div>
      </div>

      <div className="mx-auto mt-8 max-w-6xl px-5 text-xs text-muted-foreground/70 sm:px-8">
        © {new Date().getFullYear()} Nest. Informational tool · Not financial
        advice.
      </div>
    </footer>
  );
}
