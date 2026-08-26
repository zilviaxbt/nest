/**
 * nav-zones — the shell's single source of truth for the zone system
 * (docs/AURORA.md → "Navigation shell"): every route's MARKETS / DESK /
 * INTEL / EARN / SYSTEM classification, the sidebar's zone groups, and the
 * Tape scoping rule (the pit is loud on MARKETS + INTEL; the DESK is calm).
 *
 * Consumers — one registry, no drift:
 *   - Sidebar (zone groups, rail-mode zone tooltips, SYSTEM footer)
 *   - AppShell (Tape renders on MARKETS + INTEL routes only)
 *   - Header (mono breadcrumb, e.g. MARKETS / SCREENER)
 *   - Command Palette route jump list (components/palette/palette-data.ts)
 *
 * DOM-free and node-testable by design.
 */

export type NavZoneId = "markets" | "desk" | "intel" | "earn" | "system";

/** Zone display names — .terminal-title uppercases in CSS. */
export type NavZoneTitle = "Markets" | "Desk" | "Intel" | "Earn" | "System";

export interface NavItem {
  href: string;
  label: string;
  /** Glyph id rendered by the shell's NavIcon set (Sidebar.tsx). */
  icon: string;
  /** Extra fuzzy fodder for the palette jump list (aliases, old names). */
  keywords: string;
  /** Header-breadcrumb label when it should read longer than the sidebar row
   * (owner ruling 2026-08-26: sidebar "Alerts", crumb "Alerts & Notifications"). */
  crumbLabel?: string;
}

export interface NavZone {
  id: NavZoneId;
  title: NavZoneTitle;
  items: NavItem[];
}

/**
 * The sidebar's four main zone groups, in shell order. Owner rulings
 * 2026-08-26: the Roost is renamed "Leaderboards" in the shell and takes
 * Social's old INTEL slot (superseding the Wave-5 EARN seating); Social
 * moves to the DESK, right after Alerts.
 */
export const NAV_ZONES: readonly NavZone[] = [
  {
    id: "markets",
    title: "Markets",
    items: [
      { href: "/screener", label: "Screener", icon: "moon", keywords: "nest screener pairs table markets" },
      { href: "/launchpads", label: "Launchpads", icon: "rocket", keywords: "new pairs launches launchpad listings fresh tokens" },
      { href: "/trending", label: "Trending", icon: "flame", keywords: "trending hot movers" },
      { href: "/gainers-losers", label: "Gainers & Losers", icon: "arrowupdown", keywords: "gainers losers winners top movers" },
      { href: "/nft", label: "NFT", icon: "nft", keywords: "nft collections floor sales buyers wash erc721 erc1155" },
      // Placeholder route (owner 2026-08-26): tokenized stocks / RWAs vs their
      // closed counterparts, opening predictions. Page is under construction.
      { href: "/stonks", label: "Stonks", icon: "stonks", keywords: "stonks stocks rwa tokenized equities market open predictions" },
    ],
  },
  {
    id: "desk",
    title: "Desk",
    items: [
      { href: "/my-nest", label: "My Nest", icon: "nest", keywords: "dashboard board widgets desk home" },
      { href: "/swap", label: "Swap", icon: "swap", keywords: "swap trade exchange convert" },
      { href: "/multichart", label: "Multi Charts", icon: "chart", keywords: "multichart charts grid compare" },
      { href: "/favorites", label: "Favorites", icon: "star", keywords: "watchlist favorites starred saved" },
      { href: "/wallet", label: "Nestfolio", icon: "wallet", keywords: "wallet portfolio holdings balances nestfolio" },
      { href: "/notifications", label: "Alerts", crumbLabel: "Alerts & Notifications", icon: "bell", keywords: "alerts notifications inbox bell" },
      { href: "/social", label: "Social", icon: "social", keywords: "social friends guilds chat profiles" },
    ],
  },
  {
    id: "intel",
    title: "Intel",
    items: [
      { href: "/explorer", label: "Explorer", icon: "explorer", keywords: "explorer blocks transactions chain scan" },
      { href: "/nestmaps", label: "Nest Maps", icon: "crosshair", keywords: "maps graph wallets flows bubble" },
      // URLs renamed 2026-08-26 (owner): /live-feed → /terminal, /bridge-monitor
      // → /bridge. Labels deliberately unchanged; the old slugs stay in the
      // keywords so the palette still finds these by their former names.
      { href: "/terminal", label: "Live Feed", icon: "globe", keywords: "live feed terminal trades tape prints" },
      { href: "/bridge", label: "Bridge Monitor", icon: "bridge", keywords: "bridge monitor cross-chain transfers" },
      { href: "/defi", label: "Liquidity Pools", icon: "defi", keywords: "defi liquidity pools lp earn apr" },
      { href: "/leaderboards", label: "Leader Boards", icon: "roost", keywords: "leaderboards leader boards the roost ranks movers whales top profiles" },
    ],
  },
  {
    id: "earn",
    title: "Earn",
    items: [
      { href: "/staking", label: "Staking", icon: "staking", keywords: "staking stake earn yield" },
      { href: "/airdrop", label: "Airdrop", icon: "parachute", keywords: "airdrop drop claim phases" },
      { href: "/dex-boost", label: "DEX Boost", icon: "flame-boost", keywords: "dex boost promote listing" },
    ],
  },
];

/**
 * SYSTEM footer group — status + contact stay bottom-pinned in the sidebar
 * (spec: "Contact stays bottom-pinned"; /status joins it — Wave 5).
 */
export const SYSTEM_ZONE: NavZone = {
  id: "system",
  title: "System",
  items: [
    { href: "/status", label: "Status", icon: "status", keywords: "status health uptime chain indexer feed eggs" },
    { href: "/contactus", label: "Contact Us", icon: "mail", keywords: "contact support help email" },
  ],
};

/**
 * Zone classification for routes that never appear in the sidebar (detail
 * pages, account/legal/system surfaces). Labels feed the header breadcrumb.
 */
const EXTRA_ROUTES: ReadonlyArray<{ href: string; label: string; zone: NavZoneId }> = [
  { href: "/pair", label: "Pair", zone: "markets" },
  { href: "/pairs", label: "Pairs", zone: "markets" },
  { href: "/token", label: "Token", zone: "markets" },
  { href: "/tx", label: "Transaction", zone: "intel" },
  { href: "/block", label: "Block", zone: "intel" },
  { href: "/address", label: "Address", zone: "intel" },
  { href: "/bubblemaps", label: "Bubble Maps", zone: "intel" },
  { href: "/sniper", label: "Sniper", zone: "intel" },
  { href: "/socials", label: "Social", zone: "intel" },
  { href: "/u", label: "Profile", zone: "intel" },
  { href: "/nest", label: "Profile", zone: "intel" },
  { href: "/search", label: "Search", zone: "system" },
  { href: "/setup", label: "Setup", zone: "system" },
  { href: "/first-time", label: "First Flight", zone: "system" },
  { href: "/terms", label: "Terms", zone: "system" },
];

interface ZonedRoute {
  href: string;
  label: string;
  zone: NavZoneId;
}

const ALL_ROUTES: readonly ZonedRoute[] = [
  ...[...NAV_ZONES, SYSTEM_ZONE].flatMap((zone) =>
    // The crumb consumer reads these labels; the sidebar reads NAV_ZONES
    // directly, so crumbLabel diverges only the header.
    zone.items.map((item) => ({ href: item.href, label: item.crumbLabel ?? item.label, zone: zone.id })),
  ),
  ...EXTRA_ROUTES,
];

const ZONE_TITLES: Record<NavZoneId, NavZoneTitle> = {
  markets: "Markets",
  desk: "Desk",
  intel: "Intel",
  earn: "Earn",
  system: "System",
};

export function zoneTitle(zone: NavZoneId): NavZoneTitle {
  return ZONE_TITLES[zone];
}

/**
 * Longest segment-boundary match, so sibling routes that share a textual
 * prefix (/nest/0x… vs /nestmaps) never cross-classify — the rule the
 * sidebar's active-state matching has always carried.
 */
function routeFor(pathname: string | null | undefined): ZonedRoute | null {
  if (!pathname) return null;
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  let best: ZonedRoute | null = null;
  for (const route of ALL_ROUTES) {
    if (clean === route.href || clean.startsWith(`${route.href}/`)) {
      if (!best || route.href.length > best.href.length) best = route;
    }
  }
  return best;
}

/** The route's zone, or null for unregistered paths (landing, 404s). */
export function zoneForPathname(pathname: string | null | undefined): NavZoneId | null {
  return routeFor(pathname)?.zone ?? null;
}

/** Header breadcrumb parts ("MARKETS / SCREENER") — null off-registry. */
export function crumbForPathname(
  pathname: string | null | undefined,
): { zone: NavZoneTitle; label: string } | null {
  const route = routeFor(pathname);
  return route ? { zone: ZONE_TITLES[route.zone], label: route.label } : null;
}

// Tape scoping retired 2026-08-26 (owner ruling: the Tape rides every app
// page) — isTapeRoute and the MARKETS+INTEL gate went with it.
