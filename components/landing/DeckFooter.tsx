import Link from "next/link";
import { NestMark } from "@/components/landing/NestMark";

const COLUMNS = [
  {
    title: "PRODUCT",
    links: [
      { label: "Screener", href: "/screener" },
      { label: "Swap", href: "/swap" },
      { label: "Nest Maps", href: "/nestmaps" },
      { label: "My Nest", href: "/my-nest" },
    ],
  },
  {
    title: "CHAIN",
    links: [
      { label: "Explorer", href: "/explorer" },
      { label: "DeFi + Liquidity", href: "/defi" },
    ],
  },
  {
    title: "COMMUNITY",
    links: [
      { label: "Social", href: "/social" },
      { label: "Contact", href: "/contactus" },
    ],
  },
  {
    title: "LEGAL",
    links: [{ label: "Terms", href: "/terms" }],
  },
] as const;

/** Footer columns + the terminal status bar. */
export function DeckFooter() {
  return (
    <footer className="border-t border-border">
      <div className="mx-auto grid max-w-6xl grid-cols-2 gap-8 px-5 py-12 sm:grid-cols-4 sm:px-8 lg:grid-cols-5">
        <div className="col-span-2 sm:col-span-4 lg:col-span-1">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden
              className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/15 ring-1 ring-primary/40"
            >
              <NestMark className="h-4 w-4 text-primary" />
            </span>
            <span className="text-base font-bold tracking-tight text-foreground">
              Nest
            </span>
          </div>
          <p className="mt-3 font-mono text-[10px] tracking-widest text-muted-foreground">
            THE ON-CHAIN EVERYTHING-APP.
          </p>
        </div>

        {COLUMNS.map((col) => (
          <div key={col.title}>
            <p className="mb-3 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              {col.title}
            </p>
            <ul>
              {col.links.map((l) => (
                <li key={l.href}>
                  <Link
                    href={l.href}
                    className="block py-1 text-sm text-foreground/80 transition-colors hover:text-primary"
                  >
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      <div className="flex h-10 items-center justify-between gap-4 overflow-x-auto whitespace-nowrap border-t border-border px-5 font-mono text-[11px] text-muted-foreground sm:px-8">
        <span className="flex items-center gap-2">
          <span
            aria-hidden
            className="h-1.5 w-1.5 rounded-full bg-[hsl(var(--success))]"
          />
          © {new Date().getFullYear()} NEST — ALL SYSTEMS NOMINAL
        </span>
        <span className="hidden lg:block">
          SET IN SATOSHI + GEIST MONO · DRAWN IN INLINE SVG · NO TRACKERS ON THIS PAGE
        </span>
        <span>BUILT ON ROBINHOOD CHAIN + EVM</span>
      </div>
    </footer>
  );
}
