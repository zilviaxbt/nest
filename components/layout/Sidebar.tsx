"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { NestWordmark } from "@/components/brand/NestWordmark";
import { isDrawerOpenSwipe } from "@/lib/gestures";
import { NAV_ZONES, SYSTEM_ZONE, type NavItem, type NavZone } from "@/lib/nav-zones";

/**
 * The shell's navigation (docs/AURORA.md → "Navigation shell").
 *
 * Desktop: the left sidebar — the flat list restructured into the
 * MARKETS / DESK / INTEL / EARN zone groups (registry: lib/nav-zones), with
 * the SYSTEM group (Status, Contact) bottom-pinned. Zone headers are
 * .terminal-title over an 8px hairline rule, visible in expanded mode; in
 * rail mode the rule stays (constant geometry during hover-expand) and the
 * item tooltip carries the zone. Active = the inset heat edge + text-
 * foreground — the platform's one emphasis gesture, never a filled pill.
 * Rail / hover-expand / persisted pin behavior is unchanged.
 *
 * Mobile (<md): MobileTabBar carries the five flagships — Screener ·
 * My Nest · Swap (the system's one round CTA) · Explorer · Wallet
 * (Nestfolio; owner ruling 2026-08-21, replacing More) — and the FULL zone
 * nav rides MobileNavDrawer, slid out by a bookmark-style handle on the left
 * edge. Search/commands keep their mobile door via the header's palette
 * trigger (which is all the old More tab opened).
 */

function NavIcon({ icon }: { icon: string }) {
  // Uniform wrapper: 16px glyphs at stroke 1.75 (spec: "icons 16px
  // stroke-[1.75]"); per-path attributes below may still override.
  let glyph: ReactNode = null;
  switch (icon) {
    case "chart":
      glyph = (
        <>
          <rect x="2" y="3" width="20" height="14" rx="2" />
          <path d="M8 21h8" />
          <path d="M12 17v4" />
          <path d="M6 13l3-5 3 3 4-4.5" />
        </>
      );
      break;
    case "moon":
      glyph = <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />;
      break;
    case "bell":
      glyph = (
        <>
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </>
      );
      break;
    case "rocket":
      glyph = (
        <>
          {/* body angled up-right */}
          <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
          <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
          {/* fins */}
          <path d="M9 12H4s.55-3.03 2-4.5" />
          <path d="M12 15v5s3.03-.55 4.5-2" />
          {/* window */}
          <circle cx="16" cy="8" r="1.5" />
        </>
      );
      break;
    case "globe":
      glyph = (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="M2 12h20" />
          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </>
      );
      break;
    case "explorer":
      glyph = (
        <>
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
          <path d="M11 7.5 9.3 11 7.5 11m3.5 5.5 1.7-3.5 1.8 0" opacity="0.6" />
        </>
      );
      break;
    case "crosshair":
      glyph = (
        <>
          <circle cx="12" cy="12" r="10" />
          <line x1="22" y1="12" x2="18" y2="12" />
          <line x1="6" y1="12" x2="2" y2="12" />
          <line x1="12" y1="6" x2="12" y2="2" />
          <line x1="12" y1="22" x2="12" y2="18" />
          <circle cx="12" cy="12" r="4" />
          <circle cx="12" cy="12" r="1" fill="currentColor" />
        </>
      );
      break;
    case "flame":
      glyph = (
        <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
      );
      break;
    case "flame-boost":
      glyph = (
        <>
          <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
          <path d="M12 22v-3" strokeWidth="1.5" opacity="0.5" />
        </>
      );
      break;
    case "arrowupdown":
      glyph = (
        <>
          <path d="M7 3v18" />
          <path d="M3 7l4-4 4 4" />
          <path d="M17 21V3" />
          <path d="M21 17l-4 4-4-4" />
        </>
      );
      break;
    case "star":
      glyph = (
        <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
      );
      break;
    case "wallet":
      glyph = (
        <>
          <rect x="2" y="6" width="20" height="14" rx="2" />
          <path d="M2 10h20" />
          <circle cx="18" cy="16" r="1.5" />
          <path d="M22 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v1" />
        </>
      );
      break;
    case "parachute":
      glyph = (
        <>
          <path d="M12 2C6.5 2 2 6.5 2 12h20c0-5.5-4.5-10-10-10z" />
          <path d="M12 2v10" />
          <path d="M2 12c0 0 3-3 10-3s10 3 10 3" />
          <path d="M12 12l-4 10" />
          <path d="M12 12l4 10" />
          <rect x="8" y="20" width="8" height="2" rx="1" />
        </>
      );
      break;
    case "defi":
      glyph = (
        <>
          <path d="M7 20h10" />
          <path d="M10 20c5.5-2.5.8-6.4 3-10" />
          <path d="M9.5 9.4c1.1.8 1.8 2.2 2.3 3.7-2 .4-3.5.4-4.8-.3-1.2-.6-2.3-1.9-3-4.2 2.8-.5 4.4 0 5.5.8z" />
          <path d="M14.1 6a7 7 0 0 0-1.1 4c1.9-.1 3.3-.6 4.3-1.4 1-1 1.6-2.3 1.7-4.6-2.7.1-4 1-4.9 2z" />
        </>
      );
      break;
    case "staking":
      glyph = (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="M16 8h-6a2 2 0 0 0 0 4h4a2 2 0 0 1 0 4H8" />
          <path d="M12 6v2" />
          <path d="M12 16v2" />
        </>
      );
      break;
    case "bridge":
      glyph = (
        <>
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </>
      );
      break;
    case "nest":
      glyph = (
        <>
          <path d="M3 14c2.2-2.5 5.4-4 9-4s6.8 1.5 9 4" />
          <path d="M4.5 16.5c1.8 2.8 4.5 4.5 7.5 4.5s5.7-1.7 7.5-4.5" />
          <path d="M6 12.5c1.6-1.1 3.7-1.7 6-1.7s4.4.6 6 1.7" />
          <path d="M5 10.5l-1.5-2.5" />
          <path d="M19 10.5l1.5-2.5" />
          <path d="M9.5 9.2 8.5 7" />
          <path d="M14.5 9.2 15.5 7" />
          <ellipse cx="10.2" cy="13.2" rx="1.5" ry="1.9" />
          <ellipse cx="13.8" cy="13.2" rx="1.5" ry="1.9" />
        </>
      );
      break;
    case "swap":
      glyph = (
        <>
          <path d="M7 4v13" />
          <path d="M3.5 7.5 7 4l3.5 3.5" />
          <path d="M17 20V7" />
          <path d="M20.5 16.5 17 20l-3.5-3.5" />
        </>
      );
      break;
    case "social":
      // Two-person group — friends & guilds (lucide "users" outline).
      glyph = (
        <>
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </>
      );
      break;
    case "roost":
      // Egg-dots on a shared perch hairline — The Roost's own instrument.
      glyph = (
        <>
          <path d="M3 18h18" />
          <ellipse cx="7" cy="14.5" rx="2" ry="2.4" />
          <ellipse cx="12" cy="13.6" rx="2.4" ry="2.9" />
          <ellipse cx="17" cy="14.5" rx="2" ry="2.4" />
        </>
      );
      break;
    case "nft":
      // Framed collectible (lucide "image" outline) — the collections route.
      glyph = (
        <>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </>
      );
      break;
    case "stonks":
      // Trending-up arrow (lucide) — tokenized equities vs the closed floor.
      glyph = (
        <>
          <path d="M3 17l6-6 4 4 8-8" />
          <path d="M14 7h7v7" />
        </>
      );
      break;
    case "status":
      // Heartbeat line — the health instrument route.
      glyph = <path d="M22 12h-4l-3 8L9 4l-3 8H2" />;
      break;
    case "mail":
      glyph = (
        <>
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
        </>
      );
      break;
    case "more":
      glyph = (
        <>
          <circle cx="12" cy="12" r="1" />
          <circle cx="19" cy="12" r="1" />
          <circle cx="5" cy="12" r="1" />
        </>
      );
      break;
    default:
      return null;
  }
  return (
    <svg
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {glyph}
    </svg>
  );
}

const SIDEBAR_PINNED_KEY = "nest_sidebar_pinned";
const SIDEBAR_WIDTH_COLLAPSED = "3rem"; // w-12 rail
const SIDEBAR_WIDTH_EXPANDED = "13rem"; // w-52

function setSidebarWidthVar(pinned: boolean) {
  document.documentElement.style.setProperty(
    "--app-sidebar-width",
    pinned ? SIDEBAR_WIDTH_EXPANDED : SIDEBAR_WIDTH_COLLAPSED,
  );
}

/**
 * The Nest mark, pinned to the shell's top-left corner above the expand
 * control (owner placement, 2026-08-07). It rides the SAME row geometry as
 * every nav item — mx-2 + px-2 + a 16px icon slot — so the mark's center
 * lands on the rail's 24px axis in both rail and expanded modes; the mark
 * simply overflows that slot symmetrically. Rendered in the pre-mount shell
 * too (static markup, no state) so the corner never pops in.
 *
 * SIZE IS DELIBERATE (owner: as large as possible without widening the rail):
 * 40px inside the 48px rail leaves a 4px breath either side, and the source
 * PNG is pre-cropped to the glyph's own ink bounds so those 40px are all
 * mark — no transparent canvas margin eating the space. NO rounding: this
 * is a bare swirl, not a disc, and a radius would shave its outer strokes.
 * The -ml-3 pulls the 40px mark back onto the rail's 24px icon axis, since
 * the row's own padding would otherwise start it at 16px.
 *
 * The wordmark rides out with the panel: Satoshi (the UI sans — never Clash,
 * which is leashed), in --primary so it re-inks with the theme, fading on the
 * SAME opacity-only transition as every nav label so the rail's geometry
 * never shifts mid-slide.
 */
function RailBrand({ expanded }: { expanded: boolean }) {
  return (
    <Link
      href="/"
      title="Nest home"
      aria-label="Nest home"
      className="mx-2 flex h-10 shrink-0 items-center gap-2 rounded px-2 transition-opacity duration-150 hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {/* The 40px slot is fixed even though the mark inside is 36px: the rail
          collapses by animating width, and a fixed slot is what keeps the glyph
          from shifting mid-slide. Mark and wordmark are sized as a pair here and
          in the landing rail (StatusRail) — change both together. */}
      <span className="-ml-3 flex h-10 w-10 shrink-0 items-center justify-center">
        {/* eslint-disable-next-line @next/next/no-img-element -- local static
            mark; the optimizer buys nothing for a 32px chrome asset */}
        <img
          src="/brand/nest-glyph-128.png"
          alt="Nest"
          width={32}
          height={32}
          className="h-8 w-8 max-w-none shrink-0"
        />
      </span>
      {/* The logo's own wordmark, not type: see components/brand/NestWordmark.
          Height replaces the old 24px font-size — it is set to the cap height
          that text rendered, so the pair's optical weight is unchanged. */}
      <NestWordmark
        className={`h-[18px] text-primary transition-opacity duration-200 ${
          expanded ? "opacity-100" : "opacity-0"
        }`}
      />
    </Link>
  );
}

function ChevronsIcon({
  direction,
  className = "h-4 w-4",
}: {
  direction: "left" | "right";
  className?: string;
}) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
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

/** Zone header: .terminal-title over an 8px hairline. The rule renders in
 * both modes so hover-expand never shifts the item stack; only the label
 * fades (rail mode: the item tooltips carry the zone instead). */
function ZoneHeader({ title, expanded }: { title: string; expanded: boolean }) {
  return (
    <div className="mx-2 mt-2 shrink-0 border-t border-border/50 px-2 pt-2">
      <span
        className={`terminal-title block whitespace-nowrap transition-opacity duration-200 ${
          expanded ? "opacity-100" : "opacity-0"
        }`}
      >
        {title}
      </span>
    </div>
  );
}

function SidebarLink({
  item,
  zone,
  expanded,
  active,
}: {
  item: NavItem;
  zone: NavZone;
  expanded: boolean;
  active: boolean;
}) {
  return (
    <Link
      href={item.href}
      title={expanded ? item.label : `${zone.title} · ${item.label}`}
      aria-current={active ? "page" : undefined}
      className={`mx-2 flex h-8 shrink-0 items-center gap-2.5 rounded px-2 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        active
          ? "heat-edge-primary bg-primary/[0.08] text-foreground"
          : // Hover lifts the label to the SAME colour the selected row uses, so
            // approaching a row previews exactly what landing on it looks like.
            // Deliberately not the brand — orange on hover would compete with
            // the active row's own signal.
            "text-muted-foreground hover:bg-primary/[0.06] hover:text-foreground"
      }`}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <NavIcon icon={item.icon} />
      </span>
      <span
        className={`whitespace-nowrap transition-opacity duration-200 ${
          expanded ? "opacity-100" : "opacity-0"
        }`}
      >
        {item.label}
      </span>
    </Link>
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
      <aside className="fixed left-0 top-0 z-40 hidden md:flex h-screen w-12 flex-col border-r border-border bg-[hsl(var(--sidebar))] pt-2 pb-3 gap-1 overflow-x-hidden overflow-y-auto scrollbar-none">
        <RailBrand expanded={false} />
      </aside>
    );
  }

  // Pinned stays open; collapsed still auto-expands on hover.
  const expanded = pinned || hovered;

  // Segment-boundary match so /nest/0x… never lights /nestmaps (and vice
  // versa) — the rule now shared with lib/nav-zones.
  const isActive = (href: string) =>
    pathname === href || pathname.startsWith(`${href}/`);

  return (
    <aside
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={`fixed left-0 top-0 z-40 hidden md:flex h-screen flex-col border-r border-border bg-[hsl(var(--sidebar))] pt-2 pb-3 gap-1 transition-[width] duration-200 ease-in-out overflow-x-hidden overflow-y-auto scrollbar-none ${
        expanded ? "w-52" : "w-12"
      }`}
    >
      <RailBrand expanded={expanded} />

      <button
        type="button"
        onClick={() => setPinned((value) => !value)}
        title={pinned ? "Collapse panel" : "Expand panel"}
        aria-label={pinned ? "Collapse panel" : "Expand panel"}
        aria-expanded={pinned}
        className="mx-2 flex h-8 shrink-0 items-center rounded px-2 text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          <ChevronsIcon direction={pinned ? "left" : "right"} />
        </span>
      </button>

      {/* Zone groups */}
      {NAV_ZONES.map((zone) => (
        <div key={zone.id} className="flex shrink-0 flex-col gap-1">
          <ZoneHeader title={zone.title} expanded={expanded} />
          {zone.items.map((item) => (
            <SidebarLink
              key={item.href}
              item={item}
              zone={zone}
              expanded={expanded}
              active={isActive(item.href)}
            />
          ))}
        </div>
      ))}

      {/* SYSTEM footer group — status + contact stay bottom-pinned. */}
      <div className="mt-auto flex shrink-0 flex-col gap-1">
        <ZoneHeader title={SYSTEM_ZONE.title} expanded={expanded} />
        {SYSTEM_ZONE.items.map((item) => (
          <SidebarLink
            key={item.href}
            item={item}
            zone={SYSTEM_ZONE}
            expanded={expanded}
            active={isActive(item.href)}
          />
        ))}
      </div>
    </aside>
  );
}

/* ── Mobile bottom tab bar (docs/AURORA.md → "Navigation shell" MOBILE) ── */

function MobileTab({
  href,
  label,
  icon,
  active,
}: {
  href: string;
  label: string;
  icon: string;
  active: boolean;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`flex flex-col items-center justify-center gap-1 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 ${
        active ? "heat-edge-top text-foreground" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      <NavIcon icon={icon} />
      <span className="text-[10px] font-medium leading-none">{label}</span>
    </Link>
  );
}

/**
 * <md fixed bottom bar: Screener · My Nest · Swap (center — the system's one
 * round CTA, 44px rounded-full border-primary/50 outline) · Explorer · Wallet
 * (Nestfolio — owner ruling 2026-08-21: a destination beats a menu; the old
 * More slot only opened the palette, which the header still does). Solid
 * ground, safe-area padding, every hit area ≥44px (each cell is ~20vw ×
 * 56px). Active tab = the heat edge rotated to the top edge +
 * text-foreground. Hidden ≥md — the sidebar owns navigation there. The full
 * zone nav is MobileNavDrawer's job (the left-edge handle).
 */
export function MobileTabBar() {
  const pathname = usePathname();
  const isActive = (href: string) =>
    pathname === href || pathname.startsWith(`${href}/`);

  return (
    <nav
      aria-label="Primary"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background pb-[max(env(safe-area-inset-bottom),0.5rem)] md:hidden"
    >
      <div className="grid h-14 grid-cols-5">
        <MobileTab href="/screener" label="Screener" icon="moon" active={isActive("/screener")} />
        <MobileTab href="/my-nest" label="My Nest" icon="nest" active={isActive("/my-nest")} />
        <Link
          href="/swap"
          title="Swap"
          aria-label="Swap"
          aria-current={isActive("/swap") ? "page" : undefined}
          className="flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        >
          {/* The one round BUTTON in the system (Shape & elevation). */}
          <span className="flex h-11 w-11 items-center justify-center rounded-full border border-btn/50 bg-transparent text-btn-ink">
            <NavIcon icon="swap" />
          </span>
        </Link>
        <MobileTab href="/explorer" label="Explorer" icon="explorer" active={isActive("/explorer")} />
        <MobileTab href="/wallet" label="Wallet" icon="wallet" active={isActive("/wallet")} />
      </div>
    </nav>
  );
}

/* ── Mobile nav drawer (owner ruling 2026-08-21) ────────────────── */

/**
 * The full zone navigation on mobile, opened by a bookmark-style handle on
 * the left edge (owner: "a little bookmark tab … would work better than the
 * More button"). The panel is the sidebar's zone stack VERBATIM — same
 * registry, same rows, same heat-edge active grammar, on the sidebar ground —
 * so every route (Trending, NFT, Favorites, Alerts…) is finally reachable on
 * mobile without the palette. Radix Dialog supplies overlay, focus trap,
 * Escape and scroll lock; this file only supplies the surface.
 */
export function MobileNavDrawer() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  // Drag-to-open (owner 2026-08-26: "can a user swipe to expand it?"). The
  // gesture must START on the handle rather than anywhere along the screen
  // edge: a bare left-edge zone would fight iOS Safari's back-swipe and every
  // horizontally scrolling table on the page. The handle is a visible thing to
  // grab, so the gesture stays discoverable without claiming shared territory.
  const dragRef = useRef<{ x: number; y: number } | null>(null);
  const swipedRef = useRef(false);

  const beginDrag = (e: ReactPointerEvent<HTMLButtonElement>) => {
    dragRef.current = { x: e.clientX, y: e.clientY };
    // Every fresh press clears the suppression flag, so a swipe that never
    // produced a click (pointercancel) cannot swallow the NEXT tap.
    swipedRef.current = false;
    // The handle is ~20px wide and the gesture travels 40px, so the finger
    // leaves the element almost immediately — without capture the moves would
    // stop arriving and the swipe could never complete.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Capture is an optimisation, not a requirement — tap still works.
    }
  };

  const continueDrag = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragRef.current;
    if (!start || swipedRef.current) return;
    if (isDrawerOpenSwipe(e.clientX - start.x, e.clientY - start.y)) {
      swipedRef.current = true;
      dragRef.current = null;
      setOpen(true);
    }
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  // Lifting the finger after a swipe also fires a click, and Radix's trigger
  // TOGGLES — so the drawer we just opened would shut again. Radix composes
  // with checkForDefaultPrevented, so preventing default here drops its handler.
  const suppressClickAfterSwipe = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (!swipedRef.current) return;
    swipedRef.current = false;
    e.preventDefault();
  };

  // Navigating closes the drawer (covers every Link tap that changes route).
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Growing past md must ALSO close it: the panel is md:hidden, but Radix's
  // body scroll lock is not — an open-but-invisible drawer would freeze the
  // desktop page behind nothing.
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => {
      if (mq.matches) setOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const isActive = (href: string) =>
    pathname === href || pathname.startsWith(`${href}/`);

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label="Open navigation panel"
          onPointerDown={beginDrag}
          onPointerMove={continueDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onClick={suppressClickAfterSwipe}
          // Claim horizontal movement for the swipe while leaving vertical
          // movement to the page, so grabbing the handle never blocks scroll.
          style={{ touchAction: "pan-y" }}
          className="group fixed left-0 top-1/2 z-30 flex h-12 w-5 -translate-y-1/2 items-center justify-center rounded-r-lg border border-l-0 border-btn/40 bg-[hsl(var(--sidebar))] text-btn-ink transition-[height,width,border-color,color] duration-150 ease-out hover:h-16 hover:w-7 hover:border-btn hover:text-primary focus-visible:h-16 focus-visible:w-7 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:h-16 active:w-7 active:border-btn active:text-primary md:hidden after:absolute after:-inset-y-2 after:left-0 after:-right-6"
        >
          {/* Owner 2026-08-26: a 20px tab at rest, quieter than the page, that
              grows to 28px under a finger or cursor — the affordance appears
              when it is being reached for instead of sitting on top of the
              content. The ::after pad keeps the real touch target ~44px at
              BOTH sizes, so shrinking the paint never shrinks the hit area. */}
          <ChevronsIcon
            direction="right"
            className="h-3.5 w-3.5 transition-[height,width] duration-150 ease-out group-hover:h-4 group-hover:w-4 group-active:h-4 group-active:w-4"
          />
        </button>
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm md:hidden motion-safe:data-[state=open]:animate-in motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:fade-out-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col gap-1 overflow-y-auto border-r border-border bg-[hsl(var(--sidebar))] pt-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] scrollbar-none focus:outline-none md:hidden motion-safe:data-[state=open]:animate-in motion-safe:data-[state=open]:slide-in-from-left motion-safe:data-[state=open]:duration-200 motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:slide-out-to-left motion-safe:data-[state=closed]:duration-200"
        >
          <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
          <div className="flex shrink-0 items-center justify-between pr-2">
            <RailBrand expanded />
            <DialogPrimitive.Close asChild>
              <button
                type="button"
                aria-label="Close navigation panel"
                className="flex h-8 w-8 items-center justify-center rounded text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <ChevronsIcon direction="left" />
              </button>
            </DialogPrimitive.Close>
          </div>
          {/* Same-route taps never change pathname, so the route-change close
              misses them; delegation catches every link. */}
          <div
            className="flex flex-1 flex-col gap-1"
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("a")) setOpen(false);
            }}
          >
            {NAV_ZONES.map((zone) => (
              <div key={zone.id} className="flex shrink-0 flex-col gap-1">
                <ZoneHeader title={zone.title} expanded />
                {zone.items.map((item) => (
                  <SidebarLink
                    key={item.href}
                    item={item}
                    zone={zone}
                    expanded
                    active={isActive(item.href)}
                  />
                ))}
              </div>
            ))}
            {/* SYSTEM pins to the bottom when the list is short, flows when
                it scrolls — same contract as the desktop rail. */}
            <div className="mt-auto flex shrink-0 flex-col gap-1 pt-2">
              <ZoneHeader title={SYSTEM_ZONE.title} expanded />
              {SYSTEM_ZONE.items.map((item) => (
                <SidebarLink
                  key={item.href}
                  item={item}
                  zone={SYSTEM_ZONE}
                  expanded
                  active={isActive(item.href)}
                />
              ))}
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
