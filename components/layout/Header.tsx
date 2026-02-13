"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

type NavDropdownItem = { label: string; href: string };

type NavLink = {
  label: string;
  href: string;
  dropdown: NavDropdownItem[];
  breakpoint: string; // tailwind responsive class
};

const NAV_LINKS: NavLink[] = [
  {
    label: "GalaChain",
    href: "https://galachain.com",
    dropdown: [
      { label: "Learn More", href: "https://support.gala.com/hc/en-us/categories/36954817194523-Gala-DeFi" },
    ],
    breakpoint: "hidden lg:inline-flex",
  },
  {
    label: "Gala DEX",
    href: "https://swap.gala.com",
    dropdown: [
      { label: "Learn More", href: "https://support.gala.com/hc/en-us/sections/38956467184667-Gala-Swap" },
    ],
    breakpoint: "hidden lg:inline-flex",
  },
  {
    label: "Gala Launchpad",
    href: "https://pump.gala.com",
    dropdown: [
      { label: "Learn More", href: "https://support.gala.com/hc/en-us/articles/43079275709211--How-to-Launch-Your-MEME-Coin-on-GalaPump" },
    ],
    breakpoint: "hidden lg:inline-flex",
  },
  {
    label: "Gala Bridge",
    href: "https://connect.gala.com/bridge/ethereum/galachain?fromChain=ethereum&toChain=galachain",
    dropdown: [
      { label: "Learn More", href: "https://support.gala.com/hc/en-us/articles/34127069193115-How-to-Bridge-a-Token-from-Ethereum-to-GalaChain-on-GalaConnect" },
    ],
    breakpoint: "hidden xl:inline-flex",
  },
  {
    label: "Gala Wallet",
    href: "https://support.gala.com/hc/en-us/articles/38898917915931-How-to-set-up-the-Gala-Web3-Wallet-Extension-GalaChain",
    dropdown: [
      { label: "Learn More", href: "https://support.gala.com/hc/en-us/sections/38956489197595-Gala-Wallet" },
    ],
    breakpoint: "hidden xl:inline-flex",
  },
  {
    label: "Block Explorer",
    href: "#",
    dropdown: [
      { label: "ChainMeter", href: "https://chainmeter.net" },
      { label: "GalaScan", href: "https://galascan.gala.com" },
    ],
    breakpoint: "hidden xl:inline-flex",
  },
];

function NavButton({ link }: { link: NavLink }) {
  const [open, setOpen] = useState(false);
  const isBlockExplorer = link.label === "Block Explorer";

  return (
    <div
      className={`relative shrink-0 ${link.breakpoint}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      {/* Main button */}
      {isBlockExplorer ? (
        <button
          type="button"
          className={`text-[10px] border rounded px-1.5 py-0.5 transition-colors flex items-center gap-0.5 ${
            open ? "text-primary border-primary/40" : "text-muted-foreground border-border hover:text-primary hover:border-primary/40"
          }`}
        >
          {link.label}
          <svg className="h-2.5 w-2.5 opacity-50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      ) : (
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          className={`text-[10px] border rounded px-1.5 py-0.5 transition-colors flex items-center gap-0.5 ${
            open ? "text-primary border-primary/40" : "text-muted-foreground border-border hover:text-primary hover:border-primary/40"
          }`}
        >
          {link.label}
          <svg className="h-2.5 w-2.5 opacity-50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </a>
      )}

      {/* Dropdown */}
      {open && (
        <div className="absolute left-0 top-full z-50" style={{ paddingTop: 2 }}>
          <div className="rounded border border-border bg-[hsl(var(--sidebar))] shadow-lg py-0.5 min-w-[130px]">
            {link.dropdown.map((item) => (
              <a
                key={item.label}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                className="block px-3 py-1.5 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:bg-primary/10"
              >
                {item.label}
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const SearchIcon = () => (
  <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" />
  </svg>
);

export function Header() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = q.trim();
    if (trimmed) {
      router.push(`/search?q=${encodeURIComponent(trimmed)}`);
      setSearchOpen(false);
    }
  };

  // Close on Escape
  useEffect(() => {
    if (!searchOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSearchOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen]);

  // Close on click outside
  useEffect(() => {
    if (!searchOpen) return;
    const onClick = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [searchOpen]);

  // Auto-focus input when overlay opens
  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
  }, []);

  return (
    <header
      className="sticky top-0 z-30 grid h-10 items-center border-b border-border bg-[hsl(var(--sidebar))]/95 backdrop-blur px-4 overflow-visible"
      style={{ gridTemplateColumns: "1fr auto 1fr" }}
    >
      {/* ─── Left: Logo + nav links ─── */}
      <div className="flex items-center gap-2 min-w-0">
        <Link href="/" className="flex items-center gap-2 shrink-0" title="MoonWatcher">
          <Image src="/logo.png" alt="MoonWatcher" width={24} height={24} className="rounded" />
          <span className="text-xs font-bold text-primary tracking-wide hidden sm:inline">MOONWATCHER</span>
        </Link>
        {NAV_LINKS.map((link) => (
          <NavButton key={link.label} link={link} />
        ))}
        <Link
          href="/first-time"
          className="hidden lg:inline-flex text-[10px] text-muted-foreground border border-border rounded px-1.5 py-0.5 transition-colors hover:text-primary hover:border-primary/40 shrink-0"
        >
          First Time?
        </Link>
      </div>

      {/* ─── Center: Search ─── */}
      {/* Full search bar – visible at md+ */}
      <form onSubmit={handleSearch} className="hidden md:flex w-[320px] lg:w-[400px] mx-2">
        <div className="relative flex-1">
          <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3 w-3 text-primary/50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" />
          </svg>
          <input
            type="search"
            placeholder="Search pools by symbol, name, contract..."
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-7 w-full rounded border border-primary/40 bg-background/60 pl-7 pr-2 text-[11px] placeholder:text-muted-foreground/50 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30"
          />
        </div>
      </form>

      {/* Collapsed search icon – visible below md */}
      <div className="flex md:hidden mx-2 relative" ref={searchRef}>
        {!searchOpen ? (
          <button
            type="button"
            onClick={openSearch}
            className="flex items-center justify-center h-7 w-7 rounded border border-primary/40 bg-background/60 text-primary/50 hover:text-primary hover:border-primary transition-colors"
            title="Search"
          >
            <SearchIcon />
          </button>
        ) : (
          /* Expanded overlay search on small screens */
          <form
            onSubmit={handleSearch}
            className="absolute top-1/2 -translate-y-1/2 right-0 flex items-center z-50"
            style={{ width: "calc(100vw - 2rem)" }}
          >
            <div className="relative flex-1">
              <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3 w-3 text-primary/50" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" />
              </svg>
              <input
                ref={inputRef}
                type="search"
                placeholder="Search pools by symbol, name, contract..."
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="h-7 w-full rounded border border-primary/40 bg-[hsl(var(--sidebar))] pl-7 pr-8 text-[11px] placeholder:text-muted-foreground/50 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary/30 shadow-lg"
              />
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 h-4 w-4 flex items-center justify-center rounded text-muted-foreground hover:text-foreground"
              >
                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <path d="M18 6L6 18" /><path d="M6 6l12 12" />
                </svg>
              </button>
            </div>
          </form>
        )}
      </div>

      {/* ─── Right: Moonfolio ─── */}
      <div className="flex items-center justify-end">
        <Link
          href="/wallet"
          className="shrink-0 flex items-center gap-1.5 rounded border border-border px-2 py-1 text-[10px] text-muted-foreground transition-colors hover:text-primary hover:border-primary/40"
          title="Moonfolio"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="6" width="20" height="14" rx="2" />
            <path d="M2 10h20" />
            <circle cx="18" cy="16" r="1.5" />
            <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
          </svg>
          <span className="hidden lg:inline">Moonfolio</span>
        </Link>
      </div>
    </header>
  );
}
