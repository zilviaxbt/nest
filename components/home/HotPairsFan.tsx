"use client";

/**
 * HotPairsFan — the fanned-hand card carousel (owner reference, 2026-08-21).
 *
 * A symmetric arc of trading-card-style pair cards with ONE focus slot at
 * dead center. Cards never collapse or change width — focus is a TRANSFORM:
 * the focused card sits upright, scaled up, lifted above the arc, front-most,
 * and haloed; every other card recedes behind its inner neighbor as a
 * function of signed distance d from the focused index:
 *
 *   translateX(d·pitch)  translateY(|d|·drop − lift·[d=0])
 *   rotate(d·anglePerStep)  scale(1 − |d|·scaleStep)  z(60 − |d|)
 *   dim overlay opacity |d|·dimStep
 *
 * Focus auto-advances every few seconds; hovering ANY card pulls it into the
 * center (rotating the whole fan's states) and holds the cycle; leaving the
 * stage resumes it; hidden tabs and off-screen fans pause it. Each mount
 * starts on its own random phase so surfaces that stack several fans
 * (trending) don't advance in lockstep. Cards stay real links.
 *
 * MOTION-LAW EXCEPTION (deliberate, owner-directed): this organism uses
 * transforms and a gold focus halo — both otherwise outside the Aurora
 * grammar — because the owner's reference explicitly specifies them. The
 * exception is scoped to this component; `motion-reduce` drops transitions
 * so state changes snap.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { Sparkline } from "@/components/defi/Sparkline";
import { useHolderCounts } from "@/lib/hooks/useHolderCounts";
import {
  formatPercentCompact,
  formatUsdCompact,
  formatUsdPriceShort,
  tokenAccentTriple,
  tokenAvatarLetter,
} from "@/lib/format";
import type { CSSProperties } from "react";

export interface FanPair {
  key: string;
  href: string;
  symbol: string;
  quote: string;
  image: string | null;
  volume24h: number;
  change24h: number | null;
  priceUsd: number | null;
  /** Fills the foot grid's FOURTH slot (Graduated %, Launched age, …);
   * absent = the slot shows Hodl (holder count via assetId). */
  stat?: { label: string; text: string };
  /** Provenance chip in the header's right slot (launchpad name / venue). */
  chip?: { text: string; dead?: boolean };
  /** Status pill beside the price (launch cards: Live/Graduated — `tone` is
   * the full status class string from launch-helpers' statusTone). */
  badge?: { text: string; tone: string };
  /** Market cap USD → the foot grid's Mcap slot. */
  marketCap?: number | null;
  /** Liquidity/TVL USD → the foot grid's Liq slot. */
  liquidity?: number | null;
  /** 0x token address — keys the fan's own holder-count lookup (Hodl slot). */
  assetId?: string | null;
  /** Pool/pair address the mini chart's candles come from. */
  sparkPoolId?: string | null;
  /**
   * Full foot-grid override: exactly four [label, text] slots replacing the
   * default Mcap / Liq / Vol / (stat|Hodl) row. For decks whose numbers are
   * not a DEX pair's — the NFT fan uses Floor / Vol / Sales / Holders. Absent
   * = the default grid renders untouched, so every existing caller keeps its
   * exact card.
   */
  foot?: [string, string][];
}

/* Geometry: started from the reference's measurements (225x391 focus card,
 * ~94px pitch, 13px/step drop, ~1.6°/step lean), flattened per owner
 * feedback 2026-08-21, then flattened again to near-flat per owner ruling
 * 2026-08-26 — "almost no visible arch, very subtle; too much arch takes up
 * too much room". Size geometry lives in FanGeom below (FULL/COMPACT). */
const DROP = 1;
const ANGLE = 0.15;
const SCALE_STEP = 0.032;
const DIM_STEP = 0.14;
const ADVANCE_MS = 5000;
/** Hover intent: a slot claims focus only after the pointer rests this long. */
const INTENT_MS = 180;
/** Walker cadence: one focus step per tick when heading to a distant slot. */
const WALK_MS = 200;

/** Size-dependent geometry: the fan adapts to its stage instead of hiding on
 * phones (owner call 2026-08-21). topPad = lift + the halo's soft edge — the
 * stage clips overflow, so everything the focused card wears must fit. */
interface FanGeom {
  cardW: number;
  cardH: number;
  pitch: number;
  lift: number;
  topPad: number;
}
/* Card geometry: the original trading-card portrait (big square art — owner
 * verdict 2026-08-23: the large image IS the card) plus a slim sparkline
 * strip and the compact Mcap/Liq/Vol/Hodl foot beneath it. */
/* Pitch widened a step (88→96 / 62→68, owner ruling 2026-08-26): each card
 * shows a little more of itself and the hand spreads to fill its stage —
 * still six per side on the wide screens that fit them. */
const FULL: FanGeom = { cardW: 196, cardH: 316, pitch: 96, lift: 20, topPad: 20 + 44 };
// COMPACT's pitch is tighter than FULL's proportionally (56 vs 96): phones
// must show five cards, so the hand overlaps harder there — sanctioned by the
// same ruling that set MIN_SIDE_COUNT. At 56, five fit honestly from ~375px
// wide instead of only by clipping.
const COMPACT: FanGeom = { cardW: 150, cardH: 254, pitch: 56, lift: 14, topPad: 14 + 36 };

/** 4.1K-style holder counts (plain count — formatUsdCompact would add $). */
const compactCount = (n: number) =>
  new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);

/**
 * How many cards every fan should hold, whatever the viewport — the RING, not
 * the visible window (owner ruling 2026-08-26: "at least the top 15 regardless
 * of view, for any page"). Feeders import this instead of each carrying their
 * own number; five separate caps had already drifted to 12, 12, 12, 12 and 14.
 */
export const FAN_CARD_COUNT = 15;

/**
 * Side cards VISIBLE each side of center at a given stage width.
 *
 * Floor of 2 (five cards total) is deliberate: a 375px phone fits only one by
 * pure arithmetic, and three cards read as a broken carousel rather than a
 * hand (owner ruling 2026-08-26 — "at least 5 total on mobile, even if they
 * have to overlap more"). At that floor the outermost cards run past the stage
 * edges and clip, which is what a fanned hand should look like anyway.
 * Ceiling of 6 keeps wide screens from thinning into a strip.
 */
const MIN_SIDE_COUNT = 2;

function sideCountFor(width: number, g: FanGeom): number {
  const fits = Math.floor((width - g.cardW) / (2 * g.pitch));
  return Math.max(MIN_SIDE_COUNT, Math.min(6, fits));
}

/** Natural stage height for a geometry at a given width. */
function stageHeightFor(width: number, g: FanGeom): number {
  return g.topPad + g.cardH + DROP * sideCountFor(width, g) + 10;
}

/** Card image window: stored URL when it actually loads, letter-avatar
 * market object otherwise — a dead CDN link must degrade the same way as no
 * logo at all, never a broken-image square. */
function FanCardImage({
  image,
  symbol,
  letterClass = "text-3xl",
}: {
  image: string | null;
  symbol: string;
  letterClass?: string;
}) {
  const [err, setErr] = useState(false);
  if (image && !err) {
    return (
      <Image
        src={image}
        alt=""
        fill
        unoptimized
        sizes="220px"
        className="object-cover"
        onError={() => setErr(true)}
      />
    );
  }
  return (
    <div
      className="absolute inset-0 flex items-center justify-center bg-token-accent/15"
      style={{ "--token-accent": tokenAccentTriple(symbol) } as CSSProperties}
    >
      <span className={`text-token-accent font-bold ${letterClass}`}>
        {tokenAvatarLetter(symbol)}
      </span>
    </div>
  );
}

export function HotPairsFan({
  pairs,
  ariaLabel,
  fitHeight = false,
}: {
  pairs: FanPair[];
  /** Surface-specific carousel label — screener's default kept for callers
   * that predate the prop. */
  ariaLabel?: string;
  /**
   * Fit the fan into the PARENT's height instead of dictating its own —
   * dashboard widgets (MyNest) hand the fan a user-resizable box, and the
   * fixed-geometry stage clipped inside it (owner report 2026-08-23). The
   * whole hand scales down uniformly when even compact geometry overflows.
   */
  fitHeight?: boolean;
}) {
  const router = useRouter();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [geom, setGeom] = useState<FanGeom>(FULL);
  const [sideCount, setSideCount] = useState(4);
  /** Uniform shrink applied when fitHeight's box is shorter than the stage. */
  const [scale, setScale] = useState(1);
  /** Measured box height (fitHeight only) — centers the scaled stage. */
  const [boxH, setBoxH] = useState(0);
  const [focus, setFocus] = useState(0);
  /** Where focus is HEADING — focus walks toward it one step at a time
   * (owner feedback: jumping the whole fan to a distant slot in one
   * transition read as aggressive; a stepped walk reads as a wheel). */
  const [target, setTarget] = useState(0);
  const [held, setHeld] = useState(false);
  /** Off-screen fans hold still — no point paying for motion nobody sees. */
  const [inView, setInView] = useState(true);
  /** One random offset per mount, consumed by the timer's FIRST arm only, so
   * sibling fans on the same page drift apart instead of moving as a bloc. */
  const phaseRef = useRef(Math.random() * ADVANCE_MS);
  /** Mirror for event handlers that must read the CURRENT focus (zone click). */
  const focusRef = useRef(0);
  focusRef.current = focus;
  /** Hover-intent timer: a slot claims focus only after the pointer RESTS
   * on it (~180ms) — sweeping across the fan no longer churns it. */
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Press-and-drag scrubbing (owner request, mobile-first but mouse too):
   * one card per pitch-width of horizontal travel, 1:1 while the pointer is
   * down. A drag that actually moved suppresses the release's tap. */
  const drag = useRef<{ startX: number; startFocus: number; moved: boolean } | null>(null);
  const suppressTap = useRef(false);

  // Fit the fan to the stage: geometry by width, and in fitHeight mode also
  // by the box's height — FULL degrades to COMPACT, COMPACT degrades to a
  // uniform scale-down, so no widget size can clip the hand.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w <= 0) return;
      const availH = fitHeight ? el.clientHeight : Number.POSITIVE_INFINITY;
      let g = w < 560 ? COMPACT : FULL;
      if (g === FULL && stageHeightFor(w, FULL) > availH) g = COMPACT;
      let s = 1;
      if (stageHeightFor(w, g) > availH) {
        // Scaling widens the logical stage (more logical px in the same box),
        // which can admit another side card and grow the needed height a
        // touch — one fixed-point iteration settles it.
        s = Math.max(0.5, availH / stageHeightFor(w, g));
        s = Math.max(0.5, Math.min(1, availH / stageHeightFor(w / s, g)));
      }
      setGeom(g);
      setScale(s);
      setBoxH(fitHeight ? el.clientHeight : 0);
      setSideCount(sideCountFor(w / s, g));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitHeight]);

  // EVERY pair is in the ring; `sideCount` decides only how many are VISIBLE
  // at once (the rest sit at opacity 0 and skip their sparkline fetch via
  // `enabled`). Slicing the ring to the visible window instead — which this
  // did until 2026-08-26 — silently threw the rest of the hand away: a 375px
  // phone computes sideCount 1, so the fan held three cards total and
  // swiping cycled those three forever, while a wide desktop showed thirteen
  // (Jolric, mobile). Reach must not depend on viewport width.
  const count = pairs.length;
  const shown = pairs;

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      ([entry]) => setInView(entry.isIntersecting),
      { threshold: 0.15 }
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (count <= 1 || !inView) return;
    let iv: ReturnType<typeof setInterval> | null = null;
    const to = setTimeout(() => {
      // Consume the phase only when it actually ELAPSES. This effect re-arms
      // on the post-mount measure (sideCount correction changes `count`) and
      // on held/inView flips — consuming at arm time meant the first doomed
      // arm swallowed the phase and every fan restarted at 0, back in
      // lockstep (review finding, 2026-08-22).
      phaseRef.current = 0;
      iv = setInterval(() => {
        if (!held && !document.hidden) setTarget((t) => (t + 1) % count);
      }, ADVANCE_MS);
    }, phaseRef.current);
    return () => {
      clearTimeout(to);
      if (iv) clearInterval(iv);
    };
  }, [count, held, inView]);

  // The walker: one step toward the target every WALK_MS, along the ring's
  // short way — the fan rotates through positions instead of teleporting.
  useEffect(() => {
    if (focus === target) return;
    const id = setTimeout(() => {
      setFocus((f) => {
        if (f === target) return f;
        let d = target - f;
        if (d > count / 2) d -= count;
        if (d < -count / 2) d += count;
        return (f + (d > 0 ? 1 : -1) + count) % count;
      });
    }, WALK_MS);
    return () => clearTimeout(id);
  }, [focus, target, count]);

  // Clamp BOTH indices when the list shrinks (pad filters resize the fan
  // in place). An out-of-range target alone left the walker chasing a slot
  // that no longer exists — stepping forever at WALK_MS (review finding,
  // 2026-08-22).
  useEffect(() => {
    if (count <= 0) return;
    if (focus >= count) setFocus(0);
    if (target >= count) setTarget(0);
  }, [focus, target, count]);

  useEffect(() => () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
  }, []);

  // Hodl slot: the fan resolves holder counts itself so every deck gets them
  // without per-surface wiring; decks with a stat override never fetch.
  const holderIds = useMemo(
    () => shown.filter((p) => !p.stat).map((p) => p.assetId ?? null),
    [shown],
  );
  const holderCounts = useHolderCounts(holderIds);

  if (shown.length === 0) return null;

  const compact = geom === COMPACT;
  const stageH = geom.topPad + geom.cardH + DROP * sideCount + 10;
  /** Center the (possibly scaled) stage inside a taller fitHeight box. */
  const topOffset = fitHeight ? Math.max(0, (boxH - stageH * scale) / 2) : 0;

  return (
    <div
      ref={stageRef}
      role="region"
      aria-roledescription="carousel"
      aria-label={
        ariaLabel ??
        "Hottest pairs fan — arrow keys browse, Enter opens the focused pair"
      }
      tabIndex={0}
      className="relative w-full select-none overflow-hidden rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      style={{
        height: fitHeight ? "100%" : stageH,
        // Horizontal drags scrub the fan; vertical stays with the page scroll.
        touchAction: "pan-y",
      }}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onPointerDown={(e) => {
        drag.current = { startX: e.clientX, startFocus: focusRef.current, moved: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const dx = e.clientX - d.startX;
        if (!d.moved && Math.abs(dx) < 8) return;
        if (!d.moved) {
          d.moved = true;
          if (hoverTimer.current) clearTimeout(hoverTimer.current);
          stageRef.current?.setPointerCapture(e.pointerId);
        }
        // Dragging left brings the next card (to the right) into the center.
        // Pitch is in LOGICAL px — a scaled fan travels scale·pitch visually.
        const steps = Math.round(-dx / (geom.pitch * scale));
        const next = (((d.startFocus + steps) % count) + count) % count;
        if (next !== focusRef.current) {
          setFocus(next);
          setTarget(next);
        }
      }}
      onPointerUp={() => {
        if (drag.current?.moved) {
          suppressTap.current = true;
          setTimeout(() => {
            suppressTap.current = false;
          }, 80);
        }
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onFocusCapture={() => setHeld(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setTarget((t) => (t + 1) % count);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          setTarget((t) => (t - 1 + count) % count);
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          const dest = shown[focusRef.current];
          if (dest) router.push(dest.href);
        }
      }}
    >
      {/* The logical stage: geometry math lives in unscaled px; the whole
          hand (cards + interaction zones together, so hit targets always
          match pixels) scales uniformly when fitHeight's box is short. */}
      <div
        className="absolute left-0"
        style={{
          top: topOffset,
          width: scale !== 1 ? `${100 / scale}%` : "100%",
          height: stageH,
          transform: scale !== 1 ? `scale(${scale})` : undefined,
          transformOrigin: "top left",
        }}
      >
      {shown.map((pair, i) => {
        // Signed distance from focus along the ring's SHORT way, so the fan
        // stays a symmetric hand instead of a linear strip with a seam.
        let d = i - focus;
        if (d > count / 2) d -= count;
        if (d < -count / 2) d += count;
        const abs = Math.abs(d);
        const hidden = abs > sideCount;
        const focused = d === 0;
        return (
          <div
            key={pair.key}
            aria-current={focused || undefined}
            aria-label={`${pair.symbol}/${pair.quote}${focused ? " — focused" : ""}`}
            className={`pointer-events-none absolute left-1/2 block overflow-hidden rounded-xl border bg-card transition-[transform,opacity,box-shadow] duration-[400ms] ease-out motion-reduce:transition-none ${
              focused ? "border-gold/70" : "border-border"
            }`}
            style={{
              width: geom.cardW,
              height: geom.cardH,
              top: geom.topPad,
              zIndex: 60 - abs,
              opacity: hidden ? 0 : 1,
              transform: `translateX(calc(-50% + ${d * geom.pitch}px)) translateY(${
                focused ? -geom.lift : abs * DROP
              }px) rotate(${d * ANGLE}deg) scale(${1 - abs * SCALE_STEP})`,
              transformOrigin: "50% 120%",
              boxShadow: focused
                ? "0 0 24px 2px hsl(var(--gold) / 0.35), 0 0 64px 10px hsl(var(--gold) / 0.12)"
                : "none",
            }}
          >
            {/* Header band — ticker + quote/chip left, price + change right
                (the original trading-card top). */}
            <div className={`flex items-start justify-between gap-2 border-b border-border/60 bg-background/80 ${compact ? "px-2 py-1.5" : "px-2.5 py-2"}`}>
              <span className="min-w-0">
                <span className={`block truncate font-bold leading-tight text-foreground ${compact ? "text-[12px]" : "text-[13px]"}`}>
                  ${pair.symbol}
                </span>
                {pair.quote ? (
                  <span className="block truncate font-mono text-[8px] text-muted-foreground">
                    /{pair.quote}
                  </span>
                ) : pair.chip ? (
                  <span
                    className={`block truncate font-mono text-[8px] uppercase tracking-[0.08em] ${
                      pair.chip.dead ? "text-muted-foreground/40" : "text-primary/80"
                    }`}
                  >
                    {pair.chip.text}
                  </span>
                ) : null}
              </span>
              <span className="shrink-0 text-right">
                <span className={`num block font-semibold leading-tight text-foreground ${compact ? "text-[11px]" : "text-[12px]"}`}>
                  {pair.priceUsd != null ? formatUsdPriceShort(pair.priceUsd) : "—"}
                </span>
                {pair.change24h != null && (
                  <span
                    className={`num block text-[9px] font-semibold ${
                      pair.change24h > 0
                        ? "text-positive-text"
                        : pair.change24h < 0
                          ? "text-negative-text"
                          : "text-muted-foreground"
                    }`}
                  >
                    {formatPercentCompact(pair.change24h, { decimals: 1 })}
                  </span>
                )}
              </span>
            </div>

            {/* The big art window — inset with its own hairline, the card's
                soul (owner verdict). Status pill rides its corner. */}
            <div className="p-2 pb-0">
              <div className="relative aspect-square w-full overflow-hidden rounded-lg border border-border/60 bg-background/40">
                <FanCardImage image={pair.image} symbol={pair.symbol} />
                {pair.badge ? (
                  <span
                    className={`absolute right-1 top-1 rounded-full px-1.5 py-px text-[8px] font-semibold ${pair.badge.tone}`}
                  >
                    {pair.badge.text}
                  </span>
                ) : null}
              </div>
            </div>

            {/* Mini chart strip — the shared budgeted sparkline; hidden cards
                skip the fetch entirely (they're mounted at opacity 0). */}
            <div className={compact ? "px-2 pt-1" : "px-2.5 pt-1"}>
              <Sparkline
                poolId={pair.sparkPoolId}
                positive={
                  pair.change24h != null ? (pair.change24h > 0 ? true : pair.change24h < 0 ? false : null) : null
                }
                width={geom.cardW - (compact ? 16 : 20)}
                height={compact ? 22 : 28}
                enabled={!hidden}
              />
            </div>

            {/* Foot grid — Mcap / Liq / Vol / (deck stat or Hodl). */}
            <div
              className={`absolute inset-x-0 bottom-0 grid grid-cols-4 gap-1 border-t border-border/60 bg-background/40 ${
                compact ? "px-2 py-1" : "px-2.5 py-1.5"
              }`}
            >
              {(
                pair.foot ??
                ([
                  ["Mcap", pair.marketCap != null ? formatUsdCompact(pair.marketCap) : "—"],
                  ["Liq", pair.liquidity != null ? formatUsdCompact(pair.liquidity) : "—"],
                  ["Vol", formatUsdCompact(pair.volume24h)],
                  pair.stat
                    ? [pair.stat.label, pair.stat.text]
                    : [
                        "Hodl",
                        (() => {
                          const id = pair.assetId?.toLowerCase();
                          const n = id ? holderCounts[id] : undefined;
                          return n != null && n > 0 ? compactCount(n) : "—";
                        })(),
                      ],
                ] as [string, string][])
              ).map(([label, text]) => (
                <span key={label} className="min-w-0">
                  <span className="block truncate font-mono text-[7px] uppercase tracking-wider text-muted-foreground">
                    {label}
                  </span>
                  <span
                    className={`num block truncate font-semibold text-foreground ${
                      compact ? "text-[9px]" : "text-[10px]"
                    }`}
                  >
                    {text}
                  </span>
                </span>
              ))}
            </div>

            {/* Recession dim — deeper with distance from the focus slot. */}
            <span
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-background transition-opacity duration-500 motion-reduce:transition-none"
              style={{ opacity: Math.min(0.55, abs * DIM_STEP) }}
            />
          </div>
        );
      })}

      {/* STATIC slot zones — the interaction layer (owner feedback: hovering
          the moving cards re-triggered under a stationary cursor and made the
          fan uncontrollable; zones never move, so pointing at slot d simply
          brings that slot's occupant to center, once, until the cursor
          crosses into a different zone). Click on the center slot opens the
          focused pair; clicking a side slot centers it first (tap-to-center,
          tap-again-to-open — also the touch contract). */}
      {Array.from({ length: sideCount * 2 + 1 }, (_, z) => {
        const d = z - sideCount;
        const isCenter = d === 0;
        const width = isCenter ? geom.cardW : geom.pitch;
        const left = `calc(50% + ${d * geom.pitch}px - ${width / 2}px)`;
        return (
          <div
            key={`zone-${d}`}
            aria-hidden
            className="absolute top-0 h-full cursor-pointer"
            style={{ left, width, zIndex: 70 }}
            onPointerEnter={() => {
              if (hoverTimer.current) clearTimeout(hoverTimer.current);
              if (drag.current?.moved) return; // scrubbing owns the pointer
              if (!isCenter) {
                hoverTimer.current = setTimeout(() => {
                  setTarget((((focusRef.current + d) % count) + count) % count);
                }, INTENT_MS);
              }
            }}
            onPointerLeave={() => {
              if (hoverTimer.current) clearTimeout(hoverTimer.current);
            }}
            onClick={() => {
              if (hoverTimer.current) clearTimeout(hoverTimer.current);
              if (suppressTap.current) return; // that "tap" was a drag's release
              if (isCenter) {
                const dest = shown[focusRef.current];
                if (dest) router.push(dest.href);
              } else {
                setTarget((((focusRef.current + d) % count) + count) % count);
              }
            }}
          />
        );
      })}
      </div>
    </div>
  );
}
