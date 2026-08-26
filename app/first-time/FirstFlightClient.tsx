"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { DensityToggle } from "@/components/layout/DensityToggle";
import { useTheme } from "@/components/theme/ThemeProvider";
import { useWallet } from "@/lib/wallet/context";
import { DENSITIES } from "@/lib/density";
import { useDensity, useEffectiveTableDensity } from "@/lib/hooks/useDensity";
import { useFavorites } from "@/lib/hooks/useFavorites";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { deltaCell } from "@/lib/market-format";
import {
  formatUsdPrice,
  tokenAccentTriple,
  tokenAvatarLetter,
  toFiniteNumber,
} from "@/lib/format";
import { sortPools } from "@/lib/sort-pools";
import { tokenDisplayName } from "@/lib/utils";
import type { Pool } from "@/lib/types";

/**
 * First Flight — Aurora Wave 5 (docs/AURORA.md → "New features" P1):
 * 3 steps (connect optional → theme + density → star 3 tokens), completable
 * in under a minute, skippable at every step. Completion (or skipping out)
 * writes the done flag below and the flow NEVER auto-replays: revisiting
 * /first-time after completion renders the static "flight logged" state —
 * the egg-crack draw-in fires exactly once, on the hatch.
 *
 * Nothing here auto-triggers the route today (no middleware redirect, no
 * WelcomeTermsModal link — verified); any future entry point must check
 * this same flag before sending a user here.
 */
export const FIRST_FLIGHT_DONE_KEY = "nest-first-flight-done";

/** How many starred tokens "assemble a working My Nest" (spec: 3). */
const STAR_TARGET = 3;

/* Button recipes — Component grammar → BUTTONS (sentence case, no uppercase). */
const BTN_BASE =
  "inline-flex items-center justify-center rounded font-semibold transition-colors duration-150 active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const BTN_PRIMARY = `${BTN_BASE} h-9 px-4 text-[13px] border border-btn/50 bg-transparent text-btn-ink hover:border-primary hover:bg-primary/10 hover:text-primary`;
const BTN_SECONDARY = `${BTN_BASE} h-9 px-4 text-[13px] border border-border bg-secondary/50 text-foreground hover:bg-secondary`;
const BTN_GHOST = `${BTN_BASE} h-9 px-4 text-[13px] text-muted-foreground hover:bg-muted/50 hover:text-foreground`;
const BTN_GHOST_SM = `${BTN_BASE} h-8 px-3 text-[12px] text-muted-foreground hover:bg-muted/50 hover:text-foreground`;

const STEPS = ["Connect", "Look & feel", "First eggs"] as const;

type RollupPool = Pool & {
  price_usd?: number | null;
  price_change_24h?: number | null;
  token_address?: string;
};

/** Rollup rows key favorites by token address (pool_name === token_address
 *  in rollup view — same key PairTable and the watchlist use). */
function favKeyFor(pool: RollupPool): string {
  return pool.token_address ?? pool.pool_name;
}

function shortAddress(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

/* ── Market objects (round assets on the square machine) ─────────────── */

function TokenIcon({ symbol, imageUrl }: { symbol: string; imageUrl?: string | null }) {
  const [imgError, setImgError] = useState(false);
  if (imageUrl && !imgError) {
    return (
      <Image
        src={imageUrl}
        alt={symbol}
        width={20}
        height={20}
        className="h-5 w-5 flex-shrink-0 rounded-full object-cover"
        onError={() => setImgError(true)}
        unoptimized
      />
    );
  }
  return (
    <span
      className="inline-flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-token-accent/20 text-[9px] font-bold text-token-accent"
      style={{ "--token-accent": tokenAccentTriple(symbol) } as CSSProperties}
    >
      {tokenAvatarLetter(symbol)}
    </span>
  );
}

function Star({ active }: { active: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill={active ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={active ? "text-gold" : "text-muted-foreground/40"}
    >
      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
    </svg>
  );
}

/**
 * The payoff mark: one continuous stroke — egg outline flowing straight
 * into the crack, no pen lift. `animate` adds the gated draw-in class;
 * without it (revisits, reduced motion) the final frame renders statically.
 */
function EggCrack({ animate }: { animate: boolean }) {
  return (
    <svg
      viewBox="0 0 120 140"
      className="h-28 w-24 text-primary"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path
        pathLength={1}
        className={animate ? "egg-crack-stroke" : undefined}
        d="M18 78 C18 40 36 12 60 12 C84 12 102 40 102 78 C102 108 84 128 60 128 C36 128 18 108 18 78 L34 70 L46 84 L58 68 L72 82 L86 68 L102 78"
      />
    </svg>
  );
}

/* ── Shared furniture ────────────────────────────────────────────────── */

function MicroLabel({ children }: { children: ReactNode }) {
  return <p className="terminal-title">{children}</p>;
}

function Panel({ children }: { children: ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-card/72 p-5">
      {children}
    </section>
  );
}

/** One live token row (real pools cache data only — never renders fakes). */
function TokenRow({
  pool,
  ladderDensity,
  starred,
  onToggle,
}: {
  pool: RollupPool;
  ladderDensity: "comfortable" | "dense" | "pit";
  starred: boolean;
  onToggle?: () => void;
}) {
  const symbol = tokenDisplayName(pool.token0);
  const price = toFiniteNumber(pool.price_usd);
  const delta = deltaCell(pool.price_change_24h, { density: ladderDensity });
  const interactive = Boolean(onToggle);

  const inner = (
    <>
      <span className="flex w-6 shrink-0 items-center justify-center">
        <Star active={starred} />
      </span>
      <TokenIcon symbol={symbol} imageUrl={pool.token0_image} />
      <span className="min-w-0 flex-1 truncate text-left text-[13px] font-semibold text-foreground">
        {symbol}
      </span>
      <span className="num text-[12px] text-foreground">{formatUsdPrice(price)}</span>
      <span className={`num w-16 text-right text-[12px] ${delta.className}`}>
        {delta.text}
      </span>
    </>
  );

  const rowClass = `flex h-[var(--row-h)] w-full items-center gap-2 border-b border-border/60 px-2 ${
    starred ? "bg-primary/[0.06]" : ""
  }`;

  if (!interactive) {
    return <div className={rowClass}>{inner}</div>;
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={starred}
      aria-label={starred ? `Unstar ${symbol}` : `Star ${symbol}`}
      className={`${rowClass} cursor-pointer transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 ${
        starred ? "heat-edge-primary" : ""
      }`}
    >
      {inner}
    </button>
  );
}

/* ── The flow ────────────────────────────────────────────────────────── */

export function FirstFlightClient() {
  const router = useRouter();

  // "checking" until the done flag is read client-side — SSR stays
  // deterministic and a completed user never sees a frame of the flow.
  const [entry, setEntry] = useState<"checking" | "fresh" | "done">("checking");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [hatched, setHatched] = useState(false);
  const [walletModalOpen, setWalletModalOpen] = useState(false);

  const { address, isConnected } = useWallet();
  const { themeId, themes, theme, setTheme } = useTheme();
  const density = useDensity();
  const ladderDensity = useEffectiveTableDensity();
  const { favorites, toggleFavorite } = useFavorites();
  const { pools, loading, error } = usePoolsData(100);

  useEffect(() => {
    try {
      setEntry(localStorage.getItem(FIRST_FLIGHT_DONE_KEY) === "1" ? "done" : "fresh");
    } catch {
      setEntry("fresh");
    }
  }, []);

  const markDone = useCallback(() => {
    try {
      localStorage.setItem(FIRST_FLIGHT_DONE_KEY, "1");
    } catch {
      /* storage unavailable — the flow still completes for this session */
    }
  }, []);

  const finishFlight = useCallback(() => {
    markDone();
    setHatched(true);
  }, [markDone]);

  const skipAll = useCallback(() => {
    markDone();
    router.push("/screener");
  }, [markDone, router]);

  // A connection landing while on step 1 advances automatically (the modal
  // already closed itself) — one less click on the <60s path. The ref starts
  // null so an already-connected visitor is not auto-advanced on mount.
  const wasConnected = useRef<boolean | null>(null);
  useEffect(() => {
    if (wasConnected.current === false && isConnected && step === 1 && !hatched) {
      setStep(2);
    }
    wasConnected.current = isConnected;
  }, [isConnected, step, hatched]);

  const topPools = useMemo(() => {
    const rows = (sortPools(pools, "mcap") as RollupPool[]).filter(
      (p) => tokenDisplayName(p.token0) !== "—"
    );
    return rows.slice(0, 9);
  }, [pools]);

  const previewPools = useMemo(() => topPools.slice(0, 3), [topPools]);

  const starredCount = useMemo(
    () => topPools.filter((p) => favorites.has(favKeyFor(p))).length,
    [topPools, favorites]
  );
  // Pre-existing stars (returning device, cleared flag) count toward the goal —
  // the goal is a seeded watchlist, not ceremony.
  const totalStars = Math.max(starredCount, Math.min(favorites.size, STAR_TARGET));
  const goalMet = totalStars >= STAR_TARGET;

  if (entry === "checking") return null;

  /* ── Already flown: static, never replays ── */
  if (entry === "done" && !hatched) {
    return (
      <Panel>
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <EggCrack animate={false} />
          <p className="terminal-title">Flight logged</p>
          <p className="max-w-sm text-[13px] leading-relaxed text-muted-foreground">
            First Flight is already complete on this device — it only runs
            once. Theme, density, and favorites live in the header settings
            from here on.
          </p>
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            <Link href="/my-nest" className={BTN_PRIMARY}>
              Enter My Nest
            </Link>
            <Link href="/screener" className={BTN_SECONDARY}>
              Open the screener
            </Link>
          </div>
        </div>
      </Panel>
    );
  }

  /* ── The hatch: one-time payoff ── */
  if (hatched) {
    return (
      <Panel>
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <EggCrack animate />
          <h2 className="text-xl font-semibold leading-tight text-foreground">
            Your nest is ready
          </h2>
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
            <span>Theme {theme.label}</span>
            <span aria-hidden>·</span>
            <span>Density {DENSITIES.find((d) => d.id === density)?.label ?? density}</span>
            <span aria-hidden>·</span>
            <span className="num normal-case">{favorites.size}</span>
            <span>starred</span>
            <span aria-hidden>·</span>
            <span>{isConnected ? "Wallet connected" : "Wallet skipped"}</span>
          </div>
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            <Link href="/my-nest" className={BTN_PRIMARY}>
              Enter My Nest
            </Link>
            <Link href="/favorites" className={BTN_SECONDARY}>
              See your favorites
            </Link>
          </div>
        </div>
      </Panel>
    );
  }

  /* ── The 3 steps ── */
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <ol className="flex items-center gap-4">
          {STEPS.map((label, i) => {
            const n = (i + 1) as 1 | 2 | 3;
            const cls =
              n === step
                ? "text-foreground"
                : n < step
                  ? "text-primary"
                  : "text-muted-foreground/60";
            return (
              <li
                key={label}
                aria-current={n === step ? "step" : undefined}
                className={`font-mono text-[10px] uppercase tracking-[0.1em] ${cls}`}
              >
                {`0${n}`} {label}
              </li>
            );
          })}
        </ol>
        <button type="button" onClick={skipAll} className={BTN_GHOST_SM}>
          Skip for now
        </button>
      </div>

      {step === 1 ? (
        <Panel>
          <div className="space-y-4">
            <div>
              <h2 className="text-[16px] font-semibold text-foreground">
                Connect a wallet
              </h2>
              <p className="mt-1 max-w-md text-[12px] leading-relaxed text-muted-foreground">
                Optional — connecting powers Nestfolio balances, swap receipts,
                and your profile. Nest never holds funds. You can do this any
                time from the header.
              </p>
            </div>

            {isConnected && address ? (
              <div className="flex items-center gap-2">
                <span className="inline-flex h-6 items-center rounded border border-border bg-card/60 px-2 font-mono text-[11px] text-foreground">
                  {shortAddress(address)}
                </span>
                <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-success">
                  Connected
                </span>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2">
              {isConnected ? (
                <button type="button" onClick={() => setStep(2)} className={BTN_PRIMARY}>
                  Continue
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setWalletModalOpen(true)}
                    className={BTN_PRIMARY}
                  >
                    Connect wallet
                  </button>
                  <button type="button" onClick={() => setStep(2)} className={BTN_GHOST}>
                    Skip this step
                  </button>
                </>
              )}
            </div>
          </div>
          <WalletConnectModal
            open={walletModalOpen}
            onClose={() => setWalletModalOpen(false)}
          />
        </Panel>
      ) : null}

      {step === 2 ? (
        <Panel>
          <div className="space-y-5">
            <div>
              <h2 className="text-[16px] font-semibold text-foreground">
                Pick your look
              </h2>
              <p className="mt-1 max-w-md text-[12px] leading-relaxed text-muted-foreground">
                Applies instantly — the whole terminal is the preview. Change
                either any time from the header settings.
              </p>
            </div>

            <div className="space-y-2">
              <MicroLabel>Theme</MicroLabel>
              <div
                role="radiogroup"
                aria-label="Theme"
                className="grid grid-cols-2 gap-2 sm:grid-cols-3"
              >
                {themes
                  .filter((t) => !t.retired)
                  .map((t) => {
                    const active = t.id === themeId;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        title={t.description}
                        onClick={() => setTheme(t.id)}
                        className={`flex h-9 items-center gap-2 rounded border px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
                          active
                            ? "heat-edge-primary border-border bg-primary/[0.10] text-foreground"
                            : "border-border text-muted-foreground hover:bg-primary/[0.06] hover:text-foreground"
                        }`}
                      >
                        <span
                          aria-hidden
                          className="h-3 w-3 shrink-0 rounded-full border border-border"
                          style={{ backgroundColor: t.swatch.bg }}
                        >
                          <span
                            className="block h-full w-full scale-50 rounded-full"
                            style={{ backgroundColor: t.swatch.accent }}
                          />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-left">{t.label}</span>
                      </button>
                    );
                  })}
              </div>
            </div>

            <div className="space-y-2">
              <MicroLabel>Table density</MicroLabel>
              <DensityToggle />
              <p className="text-[11px] text-muted-foreground sm:hidden">
                Mobile always runs Dense — pick on a larger screen.
              </p>
              {/* Live preview off the shared pools cache — real rows or none. */}
              {previewPools.length > 0 ? (
                <div className="overflow-hidden rounded border border-border/60">
                  {previewPools.map((p) => (
                    <TokenRow
                      key={favKeyFor(p)}
                      pool={p}
                      ladderDensity={ladderDensity}
                      starred={favorites.has(favKeyFor(p))}
                    />
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setStep(3)} className={BTN_PRIMARY}>
                Continue
              </button>
              <button type="button" onClick={() => setStep(3)} className={BTN_GHOST}>
                Skip this step
              </button>
            </div>
          </div>
        </Panel>
      ) : null}

      {step === 3 ? (
        <Panel>
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-[16px] font-semibold text-foreground">
                  Star your first three tokens
                </h2>
                <p className="mt-1 max-w-md text-[12px] leading-relaxed text-muted-foreground">
                  Stars seed your favorites and follow you across the screener
                  and My Nest. Tap a row to star it.
                </p>
              </div>
              <span className="num shrink-0 text-[11px] text-muted-foreground">
                {totalStars} / {STAR_TARGET} starred
              </span>
            </div>

            {topPools.length > 0 ? (
              <div className="overflow-hidden rounded border border-border/60">
                {topPools.map((p) => {
                  const key = favKeyFor(p);
                  return (
                    <TokenRow
                      key={key}
                      pool={p}
                      ladderDensity={ladderDensity}
                      starred={favorites.has(key)}
                      onToggle={() => toggleFavorite(key)}
                    />
                  );
                })}
              </div>
            ) : (
              /* Real data only — no source, no rows. */
              <p className="font-mono text-[11px] text-muted-foreground">
                {loading
                  ? "Waiting for the pools feed…"
                  : error
                    ? "The pools feed is unreachable right now — you can star tokens from the screener later."
                    : "No pools listed yet — you can star tokens from the screener later."}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={finishFlight}
                disabled={!goalMet}
                className={BTN_PRIMARY}
              >
                Finish flight
              </button>
              <button type="button" onClick={finishFlight} className={BTN_GHOST}>
                Skip this step
              </button>
            </div>
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
