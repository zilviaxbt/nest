"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

const NAV_ITEMS = [
  { href: "/my-nest", label: "My Nest", icon: "nest" },
  { href: "/screener", label: "Nest Screener", icon: "moon" },
  { href: "/launches", label: "New Pairs", icon: "rocket" },
  { href: "/trending", label: "Trending", icon: "flame" },
  { href: "/gainers-losers", label: "Gainers & Losers", icon: "arrowupdown" },
  { href: "/defi", label: "Liquidity Pools", icon: "defi" },
  { href: "/multichart", label: "Multi Charts", icon: "chart" },
  { href: "/live-feed", label: "Live Feed", icon: "globe" },
  { href: "/bridge-monitor", label: "Bridge Monitor", icon: "bridge" },
  { href: "/explorer", label: "Nest Explorer", icon: "explorer" },
  { href: "/nestmaps", label: "Nest Maps", icon: "crosshair" },
  { href: "/watchlist", label: "Favorites", icon: "star" },
  { href: "/wallet", label: "Nestfolio", icon: "wallet" },
  { href: "/notifications", label: "Notifications", icon: "bell" },
  { href: "/social", label: "Social", icon: "social" },
  { href: "/airdrop", label: "Air Drop", icon: "parachute" },
  { href: "/staking", label: "Staking", icon: "staking" },
  { href: "/dex-boost", label: "DEX Boost", icon: "flame-boost" },
] as const;

function NavIcon({ icon }: { icon: string }) {
  switch (icon) {
    case "chart":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="3" width="20" height="14" rx="2" />
          <path d="M8 21h8" /><path d="M12 17v4" />
          <path d="M6 13l3-5 3 3 4-4.5" />
        </svg>
      );
    case "moon":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />
        </svg>
      );
    case "multichart":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="2" y="2" width="9" height="9" rx="1" /><rect x="13" y="2" width="9" height="9" rx="1" />
          <rect x="2" y="13" width="9" height="9" rx="1" /><rect x="13" y="13" width="9" height="9" rx="1" />
        </svg>
      );
    case "bubbles":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="8" cy="8" r="5" /><circle cx="17" cy="15" r="4" /><circle cx="7" cy="18" r="3" />
        </svg>
      );
    case "bell":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
      );
    case "layers":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M12 2L2 7l10 5 10-5-10-5z" /><path d="M2 17l10 5 10-5" /><path d="M2 12l10 5 10-5" />
        </svg>
      );
    case "rocket":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          {/* body angled up-right */}
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
          <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
          {/* fins */}
          <path d="M9 12H4s.55-3.03 2-4.5" />
          <path d="M12 15v5s3.03-.55 4.5-2" />
          {/* window */}
          <circle cx="16" cy="8" r="1.5" />
        </svg>
      );
    case "globe":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="M2 12h20" />
          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </svg>
      );
    case "explorer":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
          <path d="M11 7.5 9.3 11 7.5 11m3.5 5.5 1.7-3.5 1.8 0" opacity="0.6" />
        </svg>
      );
    case "crosshair":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <line x1="22" y1="12" x2="18" y2="12" />
          <line x1="6" y1="12" x2="2" y2="12" />
          <line x1="12" y1="6" x2="12" y2="2" />
          <line x1="12" y1="22" x2="12" y2="18" />
          <circle cx="12" cy="12" r="4" />
          <circle cx="12" cy="12" r="1" fill="currentColor" />
        </svg>
      );
    case "flame":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
        </svg>
      );
    case "flame-boost":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
          <path d="M12 22v-3" strokeWidth="1.5" opacity="0.5" />
        </svg>
      );
    case "arrowupdown":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 3v18" /><path d="M3 7l4-4 4 4" />
          <path d="M17 21V3" /><path d="M21 17l-4 4-4-4" />
        </svg>
      );
    case "star":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
        </svg>
      );
    case "wallet":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="6" width="20" height="14" rx="2" />
          <path d="M2 10h20" />
          <circle cx="18" cy="16" r="1.5" />
          <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
        </svg>
      );
    case "parachute":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 2C6.5 2 2 6.5 2 12h20c0-5.5-4.5-10-10-10z" />
          <path d="M12 2v10" />
          <path d="M2 12c0 0 3-3 10-3s10 3 10 3" />
          <path d="M12 12l-4 10" />
          <path d="M12 12l4 10" />
          <rect x="8" y="20" width="8" height="2" rx="1" />
        </svg>
      );
    case "defi":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 20h10" />
          <path d="M10 20c5.5-2.5.8-6.4 3-10" />
          <path d="M9.5 9.4c1.1.8 1.8 2.2 2.3 3.7-2 .4-3.5.4-4.8-.3-1.2-.6-2.3-1.9-3-4.2 2.8-.5 4.4 0 5.5.8z" />
          <path d="M14.1 6a7 7 0 0 0-1.1 4c1.9-.1 3.3-.6 4.3-1.4 1-1 1.6-2.3 1.7-4.6-2.7.1-4 1-4.9 2z" />
        </svg>
      );
    case "staking":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="M16 8h-6a2 2 0 0 0 0 4h4a2 2 0 0 1 0 4H8" />
          <path d="M12 6v2" />
          <path d="M12 16v2" />
        </svg>
      );
    case "bridge":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      );
    case "nest":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 14c2.2-2.5 5.4-4 9-4s6.8 1.5 9 4" />
          <path d="M4.5 16.5c1.8 2.8 4.5 4.5 7.5 4.5s5.7-1.7 7.5-4.5" />
          <path d="M6 12.5c1.6-1.1 3.7-1.7 6-1.7s4.4.6 6 1.7" />
          <path d="M5 10.5l-1.5-2.5" />
          <path d="M19 10.5l1.5-2.5" />
          <path d="M9.5 9.2 8.5 7" />
          <path d="M14.5 9.2 15.5 7" />
          <ellipse cx="10.2" cy="13.2" rx="1.5" ry="1.9" />
          <ellipse cx="13.8" cy="13.2" rx="1.5" ry="1.9" />
        </svg>
      );
    case "swap":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M7 4v13" /><path d="M3.5 7.5 7 4l3.5 3.5" />
          <path d="M17 20V7" /><path d="M20.5 16.5 17 20l-3.5-3.5" />
        </svg>
      );
    case "settings":
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="3" /><path d="M12 1v2m0 18v2M4.22 4.22l1.42 1.42m12.72 12.72l1.42 1.42M1 12h2m18 0h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" />
        </svg>
      );
    case "social":
      // Two-person group — friends & guilds (lucide "users" outline).
      return (
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    default:
      return null;
  }
}

const SIDEBAR_PINNED_KEY = "nest_sidebar_pinned";
const SIDEBAR_WIDTH_COLLAPSED = "3.5rem"; // w-14
const SIDEBAR_WIDTH_EXPANDED = "11rem"; // w-44

function setSidebarWidthVar(pinned: boolean) {
  document.documentElement.style.setProperty(
    "--app-sidebar-width",
    pinned ? SIDEBAR_WIDTH_EXPANDED : SIDEBAR_WIDTH_COLLAPSED,
  );
}

function ChevronsIcon({ direction }: { direction: "left" | "right" }) {
  return (
    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      {direction === "right" ? (
        <>
          <path d="m13 17 5-5-5-5" />
          <path d="m6 17 5-5-5-5" />
        </>
      ) : (
        <>
          <path d="m11 17-5-5 5-5" />
          <path d="m18 17-5-5 5-5" />
        </>
      )}
    </svg>
  );
}

export function Sidebar() {
  const pathname = usePathname();
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    let stored = false;
    try {
      stored = localStorage.getItem(SIDEBAR_PINNED_KEY) === "1";
    } catch {
      // ignore
    }
    setPinned(stored);
    setSidebarWidthVar(stored);
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    try {
      localStorage.setItem(SIDEBAR_PINNED_KEY, pinned ? "1" : "0");
    } catch {
      // ignore
    }
    setSidebarWidthVar(pinned);
  }, [pinned, mounted]);

  // Avoid hydration mismatch — render a static shell on the server
  if (!mounted) {
    return (
      <aside className="fixed left-0 top-0 z-40 hidden md:flex h-screen w-14 flex-col border-r border-border bg-[hsl(var(--sidebar))] pt-2 pb-3 gap-1 overflow-x-hidden overflow-y-auto scrollbar-none" />
    );
  }

  // Pinned stays open; collapsed still auto-expands on hover.
  const expanded = pinned || hovered;

  return (
    <aside
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`fixed left-0 top-0 z-40 hidden md:flex h-screen flex-col border-r border-border bg-[hsl(var(--sidebar))] pt-2 pb-3 gap-1 transition-[width] duration-200 ease-in-out overflow-x-hidden overflow-y-auto scrollbar-none ${
        expanded ? "w-44" : "w-14"
      }`}
    >
      <button
        type="button"
        onClick={() => setPinned((value) => !value)}
        title={pinned ? "Collapse panel" : "Expand panel"}
        aria-label={pinned ? "Collapse panel" : "Expand panel"}
        aria-expanded={pinned}
        className="flex h-10 items-center rounded-lg transition-colors mx-2 px-2 shrink-0 text-muted-foreground hover:bg-primary/10 hover:text-primary"
      >
        <span className="flex h-6 w-6 items-center justify-center shrink-0 rounded-md border border-border/60 bg-background/40">
          <ChevronsIcon direction={pinned ? "left" : "right"} />
        </span>
      </button>

      {/* Nav items */}
      {NAV_ITEMS.map((item) => {
        // Match on a segment boundary so sibling routes that share a textual
        // prefix (e.g. /nest/0x… vs /nestmaps) don't both light up.
        const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
        return (
          <Link
            key={item.href}
            href={item.href}
            title={item.label}
            className={`flex h-10 items-center gap-3 rounded-lg transition-colors mx-2 px-2 shrink-0 ${
              active
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-primary/10 hover:text-primary"
            }`}
          >
            <span className="flex h-6 w-6 items-center justify-center shrink-0">
              <NavIcon icon={item.icon} />
            </span>
            <span
              className={`text-xs font-medium whitespace-nowrap transition-opacity duration-200 ${
                expanded ? "opacity-100" : "opacity-0"
              }`}
            >
              {item.label}
            </span>
          </Link>
        );
      })}

      {/* Bottom-pinned links */}
      <div className="mt-auto flex flex-col gap-1 border-t border-border/50 pt-2 mx-2">
        {(() => {
          const contactActive = pathname === "/contactus";
          return (
            <Link
              href="/contactus"
              title="Contact Us"
              className={`flex h-10 items-center gap-3 rounded-lg transition-colors px-2 shrink-0 ${
                contactActive
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-primary/10 hover:text-primary"
              }`}
            >
              <span className="flex h-6 w-6 items-center justify-center shrink-0">
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="4" width="20" height="16" rx="2" />
                  <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                </svg>
              </span>
              <span
                className={`text-xs font-medium whitespace-nowrap transition-opacity duration-200 ${
                  expanded ? "opacity-100" : "opacity-0"
                }`}
              >
                Contact Us
              </span>
            </Link>
          );
        })()}
      </div>
    </aside>
  );
}
