"use client";

import { createPortal } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  dispatchFocusChart,
  getFocusableCharts,
  getFocusableChartsServer,
  subscribeFocusableCharts,
} from "@/lib/pair-broadcast";
import { useTheme } from "@/components/theme/ThemeProvider";
import { useDensity } from "@/lib/hooks/useDensity";
import { DENSITIES, setDensity, isDensityLevel } from "@/lib/density";
import { getPoolsLastUpdated, usePoolsData } from "@/lib/hooks/usePoolsData";
import { deltaCell } from "@/lib/market-format";
import {
  EM_DASH,
  formatUsdCompact,
  formatUsdPrice,
  tokenAvatarHue,
  tokenAvatarLetter,
} from "@/lib/format";
import { encodePoolNameForUrl, tokenDisplayName } from "@/lib/utils";
import type { Pool } from "@/lib/types";
import {
  GRID_LOCK_TOGGLE_EVENT,
  GRID_RESET_VIEW_EVENT,
  PALETTE_ROUTES,
  PALETTE_ZONES,
  buildPaletteActions,
  isGridRoute,
  isWalletAddress,
  parsePaletteQuery,
  poolTokenHits,
  rankActions,
  rankRoutes,
  resolveHexPaste,
  resolveTokenName,
  shortHex,
  tokenSearchHref,
  type HexResolution,
  type PaletteAction,
  type PaletteRoute,
  type PoolTokenHit,
  type SearchToken,
} from "./palette-data";
import { usePaletteSearch } from "./usePaletteSearch";
import {
  pushRecentSearch,
  readRecentSearches,
  type RecentSearch,
} from "./recent-searches";

/**
 * Command Palette — the platform's front door (docs/AURORA.md → "Navigation
 * shell" COMMAND PALETTE; "New features" P1; Aerie prefix-grammar graft).
 *
 * L3 surface: solid popover ground, 1px border, the system's single drop
 * shadow, blurred black backdrop. Enter = opacity + scale 0.98→1 (200ms
 * nest-out), exit = 120ms fade; reduced motion enters with the fade only and
 * exits instantly. Selection = bg-primary/[0.10] + the inset heat edge.
 *
 * Grammar: plain text searches routes + tokens + pairs via /api/search (the
 * old SearchBox flows, kept at parity) · "> " actions · "# " tokens with live
 * prices from the shared pools cache · "@ " wallet lookup · "/" route jump ·
 * a pasted 0x string resolves by length (40 hex = address, 64 = tx).
 *
 * Freshness contract: token rows ride the pools cache / search index; the
 * footer carries a counting data-age tick that flips to "stale" past 30s —
 * results the user can't trust are labeled, never dressed up.
 */

/** Palette freshness budget (docs/AURORA.md: an index older than 30s is stale). */
const FRESH_BUDGET_MS = 30_000;

/** Matches the exit animation (120ms) with a paint's worth of slack. */
const CLOSE_ANIM_MS = 130;

type Row =
  | { key: string; kind: "hex"; hex: HexResolution }
  | { key: string; kind: "wallet"; address: string }
  | { key: string; kind: "route"; route: PaletteRoute }
  | { key: string; kind: "action"; action: PaletteAction }
  | { key: string; kind: "token"; token: SearchToken; href: string }
  | { key: string; kind: "pool"; pool: Pool }
  | { key: string; kind: "cache-token"; hit: PoolTokenHit }
  | { key: string; kind: "search-all"; query: string }
  | { key: string; kind: "recent"; entry: RecentSearch };

/**
 * The route hint every row carries at its right edge.
 *
 * Market rows used to show only a price/Mcap readout, so a contract-address
 * search offered "Open address in Explorer → /explorer/address" beside a bare
 * token row with no hint of where it led. Both destinations are legitimate and
 * the user has to be able to tell them apart at a glance, so the hint is now
 * universal: /pair and /token read as the chart, /explorer/* as the explorer.
 */
function RouteHint({ href }: { href: string }) {
  const segs = href.split("?")[0].split("/").filter(Boolean);
  const [head, next] = segs;
  const label =
    head === "pair" || head === "token"
      ? `/${head} · chart`
      : // Explorer keeps its second segment so a recent entry reads exactly the
        // same as the live row it came from (/explorer/address, /explorer/tx).
        head === "explorer" && next
        ? `/${head}/${next}`
        : `/${head ?? ""}`;
  return (
    <span className="num shrink-0 text-[10px] text-muted-foreground/70">{label}</span>
  );
}

interface Group {
  title: string | null;
  rows: Row[];
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  );
}

/** 20px round market-object avatar (image, else the symbol-hash letter chip). */
function TokenThumb({ symbol, image }: { symbol: string; image?: string | null }) {
  const [err, setErr] = useState(false);
  const hue = tokenAvatarHue(symbol);

  if (image && !err) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={image}
        alt=""
        width={20}
        height={20}
        className="h-5 w-5 shrink-0 rounded-full bg-muted object-cover"
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <span
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[9px] font-bold"
      style={{
        backgroundColor: `hsl(${hue} 25% 15%)`,
        color: `hsl(${hue} 50% 65%)`,
      }}
    >
      {tokenAvatarLetter(symbol)}
    </span>
  );
}

/**
 * Footer data-age tick (TradesAgeTick / TapeTelemetry pattern): the counting
 * readout IS the liveness proof; past the budget it reads "stale" in
 * destructive with no animation.
 */
function FreshnessChip({
  getLastUpdated,
  label,
}: {
  getLastUpdated: () => number | null;
  label: string;
}) {
  const [nowMs, setNowMs] = useState<number | null>(null);
  const [sourceMs, setSourceMs] = useState<number | null>(null);

  useEffect(() => {
    const update = () => {
      setNowMs(Date.now());
      setSourceMs(getLastUpdated());
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [getLastUpdated]);

  const ageMs =
    nowMs != null && sourceMs != null ? Math.max(0, nowMs - sourceMs) : null;
  const stale = ageMs != null && ageMs > FRESH_BUDGET_MS;
  return (
    <span
      className="flex items-baseline gap-1"
      title={stale ? `${label} data older than 30s` : `Seconds since the last ${label} payload`}
    >
      <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-muted-foreground/60">
        {label}
      </span>
      <span className={`num text-[10px] ${stale ? "text-destructive" : "text-muted-foreground"}`}>
        {ageMs == null ? EM_DASH : stale ? "stale" : `${Math.floor(ageMs / 1_000)}s`}
      </span>
    </span>
  );
}

/** The bowl appears only in absence (docs/AURORA.md → EMPTY STATES). */
function BowlEmptyState({ headline, detail }: { headline: string; detail: string }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
      <svg
        aria-hidden
        viewBox="0 0 48 48"
        className="h-12 w-12 text-border"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      >
        <path d="M7 19a17 17 0 0 0 34 0" />
        <path d="M7 19h34" />
      </svg>
      <p className="font-display text-[20px] font-medium leading-tight text-foreground">
        {headline}
      </p>
      <p className="max-w-sm text-[12px] text-muted-foreground">{detail}</p>
    </div>
  );
}

const MODE_CHIP: Record<string, string | null> = {
  search: null,
  actions: "actions",
  tokens: "tokens",
  wallets: "wallets",
  routes: "pages",
};

export function CommandPalette({
  initialQuery,
  onClose,
}: {
  /** Seed for the input (e.g. "/" when opened via the slash shortcut). */
  initialQuery: string;
  /** Called once the palette has fully closed (parent unmounts + restores focus). */
  onClose: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { themes, preference, systemPair, setTheme } = useTheme();
  const density = useDensity();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState(initialQuery);
  const [activeIdx, setActiveIdx] = useState(0);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);

  // Recents are read once, on open. localStorage is not reactive and the
  // palette is short-lived, so a mount-time read is the whole lifecycle; it
  // also keeps the first render deterministic for hydration.
  const [recents, setRecents] = useState<RecentSearch[]>([]);
  useEffect(() => {
    setRecents(readRecentSearches());
  }, []);

  // Chart-focus targets the mounted board registered (0 = no board/charts) —
  // drives the "> focus chart N" rows, real or absent.
  const focusableCharts = useSyncExternalStore(
    subscribeFocusableCharts,
    getFocusableCharts,
    getFocusableChartsServer
  );

  const parsed = useMemo(() => parsePaletteQuery(query), [query]);

  // Plain-text mode reuses the SearchBox data source verbatim.
  const searchBody = parsed.mode === "search" ? parsed.body : "";
  const {
    tokens: apiTokens,
    pools: apiPools,
    loading: searchLoading,
    fetchedAt: searchFetchedAt,
  } = usePaletteSearch(searchBody);

  // "#" mode reads the shared pools cache (mounted-while-open subscription).
  const { pools: cachedPools } = usePoolsData(100);

  /* ── Result groups per the prefix grammar ──────────────────────────── */

  const groups = useMemo<Group[]>(() => {
    const g: Group[] = [];
    if (parsed.mode === "search") {
      const hex = resolveHexPaste(parsed.body);
      if (hex) {
        g.push({
          title: hex.kind === "tx" ? "Transaction" : "Address",
          rows: [{ key: `hex:${hex.value}`, kind: "hex", hex }],
        });
      }
      if (parsed.body) {
        if (apiTokens.length) {
          g.push({
            title: "Tokens",
            rows: apiTokens.slice(0, 6).map((token) => ({
              key: `token:${token.asset_id}`,
              kind: "token" as const,
              token,
              href: tokenSearchHref(token, apiPools),
            })),
          });
        }
        if (apiPools.length) {
          g.push({
            title: "Pairs",
            rows: apiPools.slice(0, 5).map((pool) => ({
              key: `pool:${pool.pool_name}`,
              kind: "pool" as const,
              pool,
            })),
          });
        }
        const routeHits = rankRoutes(parsed.body, 4);
        if (routeHits.length) {
          g.push({
            title: "Pages",
            rows: routeHits.map((route) => ({
              key: `route:${route.href}`,
              kind: "route" as const,
              route,
            })),
          });
        }
        g.push({
          title: null,
          rows: [{ key: "search-all", kind: "search-all", query: parsed.body }],
        });
      } else {
        // Empty palette: what you opened last, above the full page list.
        if (recents.length) {
          g.push({
            title: "Recent",
            rows: recents.map((entry) => ({
              key: `recent:${entry.key}`,
              kind: "recent" as const,
              entry,
            })),
          });
        }
        for (const zone of PALETTE_ZONES) {
          g.push({
            title: zone,
            rows: PALETTE_ROUTES.filter((r) => r.zone === zone).map((route) => ({
              key: `route:${route.href}`,
              kind: "route" as const,
              route,
            })),
          });
        }
      }
    } else if (parsed.mode === "actions") {
      const all = buildPaletteActions({
        themes,
        activeThemeId: preference, // "system" marks the System row, not a theme
        systemPair,
        densities: DENSITIES,
        activeDensity: density,
        onGridRoute: isGridRoute(pathname),
        focusableCharts,
      });
      const filtered = rankActions(all, parsed.body);
      const board = filtered.filter(
        (a) =>
          a.kind === "grid-lock" ||
          a.kind === "grid-reset" ||
          a.kind === "focus-chart" ||
          a.kind === "open-feed"
      );
      const themeActions = filtered.filter((a) => a.kind === "theme");
      const densityActions = filtered.filter((a) => a.kind === "density");
      if (board.length) {
        g.push({
          title: "Actions",
          rows: board.map((action) => ({ key: action.id, kind: "action" as const, action })),
        });
      }
      if (themeActions.length) {
        g.push({
          title: "Theme",
          rows: themeActions.map((action) => ({ key: action.id, kind: "action" as const, action })),
        });
      }
      if (densityActions.length) {
        g.push({
          title: "Density",
          rows: densityActions.map((action) => ({ key: action.id, kind: "action" as const, action })),
        });
      }
    } else if (parsed.mode === "tokens") {
      const hits = poolTokenHits(cachedPools, parsed.body, 8);
      if (hits.length) {
        g.push({
          title: "Tokens",
          rows: hits.map((hit) => ({
            key: `ct:${(hit.assetId ?? hit.pool.pool_name).toLowerCase()}`,
            kind: "cache-token" as const,
            hit,
          })),
        });
      } else if (parsed.body) {
        g.push({
          title: null,
          rows: [{ key: "search-all", kind: "search-all", query: parsed.body }],
        });
      }
    } else if (parsed.mode === "wallets") {
      if (isWalletAddress(parsed.body)) {
        g.push({
          title: "Wallet",
          rows: [{ key: `wallet:${parsed.body}`, kind: "wallet", address: parsed.body }],
        });
      }
    } else if (parsed.mode === "routes") {
      if (parsed.body) {
        const hits = rankRoutes(parsed.body);
        if (hits.length) {
          g.push({
            title: "Pages",
            rows: hits.map((route) => ({
              key: `route:${route.href}`,
              kind: "route" as const,
              route,
            })),
          });
        }
      } else {
        for (const zone of PALETTE_ZONES) {
          g.push({
            title: zone,
            rows: PALETTE_ROUTES.filter((r) => r.zone === zone).map((route) => ({
              key: `route:${route.href}`,
              kind: "route" as const,
              route,
            })),
          });
        }
      }
    }
    return g;
  }, [parsed, apiTokens, apiPools, cachedPools, themes, preference, systemPair, density, pathname, focusableCharts, recents]);

  const flat = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
  const indexByKey = useMemo(
    () => new Map(flat.map((row, i) => [row.key, i])),
    [flat]
  );
  const effIdx = flat.length ? Math.min(activeIdx, flat.length - 1) : -1;
  const optId = useCallback((i: number) => `${listId}-opt-${i}`, [listId]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (effIdx < 0) return;
    document.getElementById(optId(effIdx))?.scrollIntoView({ block: "nearest" });
  }, [effIdx, optId]);

  // Focus the input on mount, caret at the end of any seeded query.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, []);

  /* ── Close / run ───────────────────────────────────────────────────── */

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (prefersReducedMotion()) {
      onClose();
      return;
    }
    setClosing(true);
    window.setTimeout(onClose, CLOSE_ANIM_MS);
  }, [onClose]);

  const navigate = useCallback(
    (href: string) => {
      router.push(href);
      requestClose();
    },
    [router, requestClose]
  );

  const runAction = useCallback(
    (action: PaletteAction) => {
      switch (action.kind) {
        case "theme":
          if (action.arg) setTheme(action.arg);
          inputRef.current?.focus(); // stays open — the re-skin is live feedback
          return;
        case "density":
          if (action.arg && isDensityLevel(action.arg)) setDensity(action.arg);
          inputRef.current?.focus();
          return;
        case "grid-lock":
          window.dispatchEvent(new Event(GRID_LOCK_TOGGLE_EVENT));
          requestClose();
          return;
        case "grid-reset":
          window.dispatchEvent(new Event(GRID_RESET_VIEW_EVENT));
          requestClose();
          return;
        case "focus-chart": {
          const index = Number(action.arg);
          if (Number.isInteger(index)) dispatchFocusChart(index);
          requestClose();
          return;
        }
        case "open-feed":
          navigate("/live-feed");
          return;
      }
    },
    [setTheme, requestClose, navigate]
  );

  /**
   * Remember a result the user opened. Route and action rows are skipped on
   * purpose — the empty palette already lists every page and command, so
   * recording them would echo the list back at itself.
   */
  const remember = useCallback((row: Row, href: string) => {
    const entry = ((): RecentSearch | null => {
      switch (row.kind) {
        case "token": {
          const { name, symbol } = resolveTokenName(row.token);
          return {
            key: `token:${row.token.asset_id || row.token.asset_address}`,
            label: symbol || name,
            sub: shortHex(row.token.asset_address || row.token.asset_id, 8, 6),
            href,
          };
        }
        case "pool":
          return {
            key: `pool:${row.pool.pool_name}`,
            label: `${tokenDisplayName(row.pool.token0)}/${tokenDisplayName(row.pool.token1)}`,
            sub: shortHex(row.pool.pool_hash ?? row.pool.pool_name, 8, 6),
            href,
          };
        case "cache-token":
          return {
            key: `token:${row.hit.symbol}`,
            label: row.hit.symbol,
            sub: row.hit.pairLabel,
            href,
          };
        case "hex":
          return {
            key: `hex:${row.hex.value}`,
            label: row.hex.kind === "tx" ? "Transaction" : "Address",
            sub: shortHex(row.hex.value, 10, 8),
            href,
          };
        case "wallet":
          return {
            key: `wallet:${row.address}`,
            label: "Wallet",
            sub: shortHex(row.address, 10, 8),
            href,
          };
        case "search-all":
          return { key: `search:${row.query}`, label: row.query, sub: "Search everything", href };
        case "recent":
          return row.entry;
        default:
          return null;
      }
    })();
    if (entry) setRecents(pushRecentSearch(entry));
  }, []);

  const runRow = useCallback(
    (row: Row | undefined) => {
      if (!row) return;
      const go = (href: string) => {
        remember(row, href);
        navigate(href);
      };
      switch (row.kind) {
        case "hex":
          go(row.hex.href);
          return;
        case "wallet":
          go(`/explorer/address/${row.address}`);
          return;
        case "route":
          navigate(row.route.href);
          return;
        case "token":
          go(row.href);
          return;
        case "pool":
          go(`/pair/${encodePoolNameForUrl(row.pool.pool_name)}`);
          return;
        case "cache-token":
          go(`/pair/${encodePoolNameForUrl(row.hit.pool.pool_name)}`);
          return;
        case "search-all":
          go(`/search?q=${encodeURIComponent(row.query)}`);
          return;
        case "recent":
          go(row.entry.href);
          return;
        case "action":
          runAction(row.action);
          return;
      }
    },
    [navigate, runAction, remember]
  );

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      requestClose();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      requestClose();
      return;
    }
    if (e.key === "Tab") {
      // Single-field focus trap: the combobox input is the only tab stop.
      e.preventDefault();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flat.length) setActiveIdx((effIdx + 1) % flat.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flat.length) setActiveIdx(effIdx <= 0 ? flat.length - 1 : effIdx - 1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      runRow(effIdx >= 0 ? flat[effIdx] : undefined);
    }
  };

  /* ── Row rendering ─────────────────────────────────────────────────── */

  const renderRowContent = (row: Row) => {
    switch (row.kind) {
      case "route":
        return (
          <>
            <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
              {row.route.label}
            </span>
            <span className="num shrink-0 text-[10px] text-muted-foreground/70">
              {row.route.href}
            </span>
          </>
        );
      case "action":
        return (
          <>
            {row.action.swatch ? (
              <span
                aria-hidden
                className="h-3 w-3 shrink-0 rounded-full ring-1 ring-inset ring-border"
                style={{ backgroundColor: row.action.swatch.accent }}
              />
            ) : null}
            <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
              {row.action.label}
            </span>
            {row.action.sub ? (
              <span className="hidden min-w-0 truncate text-[11px] text-muted-foreground sm:block">
                {row.action.sub}
              </span>
            ) : null}
            {row.action.current ? (
              <span className="num shrink-0 text-[10px] text-primary">current</span>
            ) : null}
          </>
        );
      case "token": {
        const { name, symbol } = resolveTokenName(row.token);
        return (
          <>
            <TokenThumb symbol={symbol || name} image={row.token.asset_image} />
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-1.5">
                <span className="truncate text-[13px] font-semibold text-foreground">
                  {symbol}
                </span>
                {name && name.toLowerCase() !== symbol.toLowerCase() ? (
                  <span className="truncate text-[11px] text-muted-foreground">{name}</span>
                ) : null}
              </span>
              <span className="num block truncate text-[10px] text-muted-foreground/60">
                {shortHex(row.token.asset_address || row.token.asset_id, 8, 6)}
              </span>
            </span>
            <span className="shrink-0 text-right">
              <span className="terminal-title block">Mcap</span>
              <span className="num block text-[11px] text-foreground/80">
                {formatUsdCompact(row.token.market_cap_usd)}
              </span>
            </span>
            <RouteHint href={row.href} />
          </>
        );
      }
      case "pool": {
        const s0 = tokenDisplayName(row.pool.token0);
        const s1 = tokenDisplayName(row.pool.token1);
        return (
          <>
            <span className="flex shrink-0 -space-x-1.5">
              <TokenThumb symbol={s0} image={row.pool.token0_image} />
              <TokenThumb symbol={s1} image={row.pool.token1_image} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-foreground">
                {s0}/{s1}
              </span>
              <span className="num block truncate text-[10px] text-muted-foreground/60">
                {shortHex(row.pool.pool_hash ?? row.pool.pool_name, 8, 6)}
              </span>
            </span>
            <span className="shrink-0 text-right">
              <span className="terminal-title block">TVL</span>
              <span className="num block text-[11px] text-foreground/80">
                {formatUsdCompact(row.pool.tvl_usd)}
              </span>
            </span>
            <RouteHint href="/pair" />
          </>
        );
      }
      case "cache-token": {
        const dc = deltaCell(row.hit.change24h);
        return (
          <>
            <TokenThumb symbol={row.hit.symbol} image={row.hit.image} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-foreground">
                {row.hit.symbol}
              </span>
              <span className="num block truncate text-[10px] text-muted-foreground/60">
                {row.hit.pairLabel}
              </span>
            </span>
            <span className="flex shrink-0 items-baseline gap-2">
              <span className="num text-[12px] text-foreground">
                {formatUsdPrice(row.hit.priceUsd)}
              </span>
              <span className={`num text-[11px] ${dc.className}`}>{dc.text}</span>
            </span>
            <RouteHint href="/pair" />
          </>
        );
      }
      case "recent":
        return (
          <>
            <span className="flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground/60">
              <svg
                aria-hidden
                viewBox="0 0 24 24"
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 3v5h5" />
                <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
                <path d="M12 7v5l3 2" />
              </svg>
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-foreground">
                {row.entry.label}
              </span>
              {row.entry.sub ? (
                <span className="num block truncate text-[10px] text-muted-foreground/60">
                  {row.entry.sub}
                </span>
              ) : null}
            </span>
            <RouteHint href={row.entry.hint ?? row.entry.href} />
          </>
        );
      case "hex":
        return (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-foreground">
                {row.hex.kind === "tx"
                  ? "Open transaction in Explorer"
                  : "Open address in Explorer"}
              </span>
              <span className="num block truncate text-[10px] text-muted-foreground/60">
                {shortHex(row.hex.value, 10, 8)}
              </span>
            </span>
            <span className="num shrink-0 text-[10px] text-muted-foreground/70">
              {row.hex.kind === "tx" ? "/explorer/tx" : "/explorer/address"}
            </span>
          </>
        );
      case "wallet":
        return (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold text-foreground">
                Open wallet in Explorer
              </span>
              <span className="num block truncate text-[10px] text-muted-foreground/60">
                {shortHex(row.address, 10, 8)}
              </span>
            </span>
            <span className="num shrink-0 text-[10px] text-muted-foreground/70">
              /explorer/address
            </span>
          </>
        );
      case "search-all":
        return (
          <>
            <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
              Search everything for &ldquo;
              <span className="text-foreground">{row.query}</span>&rdquo;
            </span>
            <span className="num shrink-0 text-[10px] text-muted-foreground/70">/search</span>
          </>
        );
    }
  };

  const renderRow = (row: Row) => {
    const i = indexByKey.get(row.key) ?? -1;
    const active = i === effIdx;
    return (
      <div
        key={row.key}
        id={optId(i)}
        role="option"
        aria-selected={active}
        onMouseEnter={() => setActiveIdx(i)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => runRow(row)}
        className={`flex min-h-9 cursor-pointer items-center gap-2.5 px-3 py-1.5 transition-colors duration-150 ${
          active ? "heat-edge-primary bg-primary/[0.10]" : ""
        }`}
      >
        {renderRowContent(row)}
      </div>
    );
  };

  /* ── Empty / loading interstitials ─────────────────────────────────── */

  const hasApiResults = apiTokens.length > 0 || apiPools.length > 0;
  const showSearchSkeleton =
    parsed.mode === "search" && !!parsed.body && searchLoading && !hasApiResults;
  const showSearchEmpty =
    parsed.mode === "search" &&
    !!parsed.body &&
    !searchLoading &&
    !hasApiResults &&
    !resolveHexPaste(parsed.body) &&
    rankRoutes(parsed.body, 1).length === 0;
  const showTokensEmpty =
    parsed.mode === "tokens" &&
    !!parsed.body &&
    poolTokenHits(cachedPools, parsed.body, 1).length === 0;
  const walletHint =
    parsed.mode === "wallets" && !isWalletAddress(parsed.body)
      ? parsed.body
        ? "Not a wallet address yet — 0x plus 40 hex characters."
        : "Paste a wallet address (0x plus 40 hex characters)."
      : null;
  const actionsEmpty = parsed.mode === "actions" && flat.length === 0;
  const routesEmpty = parsed.mode === "routes" && !!parsed.body && flat.length === 0;

  const modeChip = MODE_CHIP[parsed.mode];

  const searchAtGetter = useCallback(() => searchFetchedAt, [searchFetchedAt]);
  const freshness =
    parsed.mode === "tokens" ? (
      <FreshnessChip getLastUpdated={getPoolsLastUpdated} label="pools" />
    ) : parsed.mode === "search" && parsed.body && (hasApiResults || searchLoading) ? (
      <FreshnessChip getLastUpdated={searchAtGetter} label="index" />
    ) : null;

  return createPortal(
    <div className="fixed inset-0 z-[120]" onKeyDown={onKeyDown}>
      <button
        type="button"
        aria-label="Close command palette"
        tabIndex={-1}
        onClick={requestClose}
        className={`absolute inset-0 h-full w-full cursor-default bg-black/60 backdrop-blur-sm ${
          closing ? "opacity-0 transition-opacity [transition-duration:120ms] ease-in" : ""
        }`}
      />
      <div className="pointer-events-none absolute inset-x-0 top-[10vh] flex justify-center px-3">
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Command palette"
          className={`pointer-events-auto flex w-full max-w-xl flex-col overflow-hidden rounded border border-border bg-popover shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] ${
            closing ? "animate-palette-out pointer-events-none" : "animate-palette-in"
          }`}
        >
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
            <svg
              className="h-4 w-4 shrink-0 text-muted-foreground/60"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden
            >
              <circle cx="11" cy="11" r="8" />
              <path d="M21 21l-4.3-4.3" />
            </svg>
            {modeChip ? (
              <span className="terminal-title shrink-0 rounded border border-border bg-card/60 px-1.5 py-0.5">
                {modeChip}
              </span>
            ) : null}
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search anything, tokens, wallets, txs…"
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={effIdx >= 0 ? optId(effIdx) : undefined}
              className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
            />
            {searchLoading && parsed.mode === "search" && parsed.body ? (
              <span
                aria-hidden
                className="h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-muted-foreground/30 border-t-foreground motion-safe:animate-spin"
              />
            ) : null}
          </div>

          <div className="max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain pb-1">
            {showSearchSkeleton ? (
              <div className="space-y-1.5 px-3 py-2" aria-hidden>
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="skeleton h-9 rounded" />
                ))}
              </div>
            ) : null}

            {showSearchEmpty ? (
              <BowlEmptyState
                headline="Nothing roosting here"
                detail="No token, pair or page matches — Search everything below sweeps the full index."
              />
            ) : null}
            {showTokensEmpty ? (
              <BowlEmptyState
                headline="Nothing roosting here"
                detail="No match in the live pools cache — Search everything below sweeps the full index."
              />
            ) : null}
            {walletHint ? (
              <p className="num px-3 py-4 text-[11px] text-muted-foreground">{walletHint}</p>
            ) : null}
            {actionsEmpty ? (
              <p className="num px-3 py-4 text-[11px] text-muted-foreground">
                No matching actions.
              </p>
            ) : null}
            {routesEmpty ? (
              <p className="num px-3 py-4 text-[11px] text-muted-foreground">
                No matching pages.
              </p>
            ) : null}

            <div id={listId} role="listbox" aria-label="Command palette results">
              {groups.map((group, gi) => (
                <div
                  key={group.title ?? `group-${gi}`}
                  role="group"
                  aria-label={group.title ?? undefined}
                >
                  {group.title ? (
                    <div aria-hidden className="terminal-title px-3 pb-1 pt-2">
                      {group.title}
                    </div>
                  ) : null}
                  {group.rows.map(renderRow)}
                </div>
              ))}
            </div>
          </div>

          <footer className="flex h-8 shrink-0 items-center gap-3 overflow-hidden border-t border-border px-3">
            <span className="num shrink-0 text-[10px] text-muted-foreground/70">
              ↑↓ · ↵ open · esc
            </span>
            <span className="num hidden truncate text-[10px] text-muted-foreground/50 sm:block">
              &gt; actions · # tokens · @ wallets · / pages · 0x auto
            </span>
            <span className="ml-auto shrink-0">{freshness}</span>
          </footer>
        </div>
      </div>
    </div>,
    document.body
  );
}
