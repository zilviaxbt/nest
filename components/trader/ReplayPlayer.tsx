"use client";

/**
 * The trade replay (mandate #3.5, the Trickshot idea made verifiable): a
 * trader's position in one token played forward on the real chart — the
 * drawdowns they held through, the candles they sold into — with a running
 * REALIZED PnL counter computed by the same clamp rule as everywhere else
 * (qty derived usd/price, sells realize only covered inventory at average
 * cost, an unpriced sell retires the tracked position for losses only).
 * Every marker is an archived swap with a tx receipt below the chart.
 *
 * House rules: a PnL of unknown is an em dash, never zero; no decoration
 * pretending to be data; prefers-reduced-motion renders the finished frame
 * with a scrubber instead of autoplaying.
 */

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { tokenColor } from "@/lib/canvas-theme";
import { EM_DASH, formatUsdCompact } from "@/lib/format";
import { shortenAddress } from "@/lib/explorer/format";

export interface ReplayData {
  token: string;
  symbol: string;
  pool: string | null;
  intervalSec: number;
  candles: Array<{ t: number; o: number; h: number; l: number; c: number }>;
  trades: Array<{
    ts: number;
    side: string;
    amountUsd: number | null;
    priceUsd: number | null;
    txHash: string;
  }>;
  realizedPnl: number | null;
  totalTradeCount: number;
  truncated: boolean;
  staleTotal: boolean;
}

/** Play duration at 1x — long enough to feel a hold, short enough to share. */
const PLAY_MS = 10_000;

/** Mirrors DUST_SELL_USD in backend/src/services/ClampPnlRollupService.ts. */
const DUST_SELL_USD = 1;

/**
 * The clamp rule, client-side, for the running counter only (display). It
 * must match the verified total's rule (backend ClampPnlRollupService and
 * scripts/lib/trader-pnl-accumulator.mjs), including the 2026-10-07
 * amendment: an unpriced sell (unless its known USD value is dust) retires
 * the tracked position, and a later sell the position cannot cover draws on
 * that retired inventory for a loss, never a gain.
 */
export function runningPnl(
  trades: ReplayData["trades"],
  uptoTs: number,
): { realized: number; scored: number } {
  let boughtQty = 0;
  let boughtUsd = 0;
  let position = 0;
  let retired = 0;
  let realized = 0;
  let scored = 0;
  for (const t of trades) {
    if (t.ts > uptoTs) break;
    const usdKnown = t.amountUsd !== null && Number.isFinite(t.amountUsd);
    const usd = t.amountUsd ?? 0;
    const price = t.priceUsd ?? 0;
    const qty = usd > 0 && price > 0 ? usd / price : 0;
    if (!(qty > 0) || !Number.isFinite(qty) || !Number.isFinite(usd)) {
      if (t.side === "sell" && !(usdKnown && usd < DUST_SELL_USD)) {
        retired += position;
        position = 0;
      }
      continue;
    }
    scored += 1;
    if (t.side === "buy") {
      boughtQty += qty;
      boughtUsd += usd;
      position += qty;
    } else {
      const avg = boughtQty > 0 ? boughtUsd / boughtQty : 0;
      const covered = Math.min(qty, position);
      const fromRetired = Math.min(qty - covered, retired);
      if (avg > 0 && covered > 0) realized += (usd * covered) / qty - covered * avg;
      if (avg > 0 && fromRetired > 0) realized += Math.min(0, (usd * fromRetired) / qty - fromRetired * avg);
      position = Math.max(0, position - qty);
      retired -= fromRetired;
    }
  }
  return { realized, scored };
}

export function ReplayPlayer({ trader, data }: { trader: string; data: ReplayData }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number | null>(null);
  const progressRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [progress, setProgress] = useState(0);
  const [reducedMotion, setReducedMotion] = useState(false);

  const { t0, t1 } = useMemo(() => {
    const ts: number[] = [
      ...data.candles.map((c) => c.t),
      ...data.trades.map((t) => t.ts),
    ];
    const min = Math.min(...ts);
    const max = Math.max(...ts) + data.intervalSec;
    return { t0: min, t1: max };
  }, [data]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (mq?.matches) {
      setReducedMotion(true);
      setProgress(1);
      progressRef.current = 1;
    } else {
      setPlaying(true);
    }
  }, []);

  const draw = useCallback(
    (p: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const cssW = canvas.clientWidth;
      const cssH = canvas.clientHeight;
      if (canvas.width !== cssW * dpr) canvas.width = cssW * dpr;
      if (canvas.height !== cssH * dpr) canvas.height = cssH * dpr;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const cutoff = t0 + (t1 - t0) * p;
      // pad.t matches the sell glyph's 18px upward reach exactly as pad.b
      // matches the buy glyph's downward reach — a sell at the range high
      // must render whole, not clipped at the canvas edge.
      const pad = { l: 8, r: 64, t: 18, b: 18 };
      const w = cssW - pad.l - pad.r;
      const h = cssH - pad.t - pad.b;

      // Price range over the WHOLE window so the axis never jumps mid-play —
      // and over the TRADES as well as the candles: markers plot trades from
      // every pool of the token while candles chart only the busiest pool, so
      // a secondary pool's price can sit outside the candle envelope. A
      // receipt must never be silently clipped off-canvas.
      let lo = Infinity;
      let hi = -Infinity;
      for (const c of data.candles) {
        lo = Math.min(lo, c.l);
        hi = Math.max(hi, c.h);
      }
      for (const t of data.trades) {
        if (t.priceUsd && t.priceUsd > 0) {
          lo = Math.min(lo, t.priceUsd);
          hi = Math.max(hi, t.priceUsd);
        }
      }
      if (!Number.isFinite(lo)) {
        lo = 0;
        hi = 1;
      } else if (hi <= lo) {
        // One price in the whole window: pad it rather than fabricate 0..1.
        const m = lo;
        lo = m * 0.95;
        hi = m * 1.05 || 1;
      }
      const x = (ts: number) => pad.l + ((ts - t0) / (t1 - t0)) * w;
      const y = (price: number) => pad.t + (1 - (price - lo) / (hi - lo)) * h;

      // Every color below is a THEME TOKEN read at draw time (canvas cannot
      // inherit classes — see lib/canvas-theme). Market direction speaks
      // positive/negative, chrome speaks muted-foreground, so the replay
      // repaints correctly in Satoshi, Flashbang, or anything later.
      const inkFaint = tokenColor("muted-foreground", 0.2);
      const inkLabel = tokenColor("muted-foreground", 0.9);
      const up900 = tokenColor("positive", 0.9);
      const up850 = tokenColor("positive", 0.85);
      const down900 = tokenColor("negative", 0.9);
      const down850 = tokenColor("negative", 0.85);

      // Faint grid (3 lines) + right-edge price labels.
      ctx.strokeStyle = inkFaint;
      ctx.fillStyle = inkLabel;
      ctx.font = "10px ui-monospace, monospace";
      ctx.lineWidth = 1;
      for (let i = 0; i <= 2; i++) {
        const gy = pad.t + (h * i) / 2;
        ctx.beginPath();
        ctx.moveTo(pad.l, gy);
        ctx.lineTo(pad.l + w, gy);
        ctx.stroke();
        const price = hi - ((hi - lo) * i) / 2;
        ctx.fillText(price >= 1 ? price.toFixed(2) : price.toPrecision(3), pad.l + w + 6, gy + 3);
      }

      // Candles up to the cursor — revealed when their bucket CLOSES, never at
      // bucket start. A candle's OHLC includes everything that happened inside
      // it, so painting it early shows the crash before the sell that caused
      // it, inverting the exact story a replay exists to tell. (t1 already
      // includes +intervalSec, so the final candle completes by progress=1.)
      const cw = Math.max(1.5, (w / Math.max(data.candles.length, 1)) * 0.7);
      for (const c of data.candles) {
        if (c.t + data.intervalSec > cutoff) break;
        const cx = x(c.t + data.intervalSec / 2);
        const up = c.c >= c.o;
        ctx.strokeStyle = up ? up900 : down900;
        ctx.fillStyle = up ? up850 : down850;
        ctx.beginPath();
        ctx.moveTo(cx, y(c.h));
        ctx.lineTo(cx, y(c.l));
        ctx.stroke();
        const top = y(Math.max(c.o, c.c));
        const bot = y(Math.min(c.o, c.c));
        ctx.fillRect(cx - cw / 2, top, cw, Math.max(1, bot - top));
      }

      // Trade markers up to the cursor — receipts, not decoration.
      for (const t of data.trades) {
        if (t.ts > cutoff) break;
        if (!(t.priceUsd && t.priceUsd > 0)) continue;
        const mx = x(t.ts);
        const my = y(t.priceUsd);
        const buy = t.side === "buy";
        ctx.fillStyle = buy ? tokenColor("positive") : tokenColor("negative");
        ctx.beginPath();
        if (buy) {
          ctx.moveTo(mx, my + 10);
          ctx.lineTo(mx - 5, my + 18);
          ctx.lineTo(mx + 5, my + 18);
        } else {
          ctx.moveTo(mx, my - 10);
          ctx.lineTo(mx - 5, my - 18);
          ctx.lineTo(mx + 5, my - 18);
        }
        ctx.closePath();
        ctx.fill();
      }
    },
    [data, t0, t1],
  );

  useEffect(() => {
    if (!playing) return;
    // `alive` dies with this effect run: a scrub (playing=false) or a speed
    // change tears the run down, and any already-scheduled rAF frame sees the
    // flag and drops itself instead of overwriting the scrubbed position.
    let alive = true;
    startRef.current = null;
    const base = progressRef.current >= 1 ? 0 : progressRef.current;
    let lastStateAt = 0;
    const step = (now: number) => {
      if (!alive) return;
      if (startRef.current === null) startRef.current = now;
      const p = Math.min(1, base + ((now - startRef.current) / PLAY_MS) * speed);
      progressRef.current = p;
      // The CANVAS paints every frame; React re-renders (the counter and a
      // 500-row receipts list) at ~10fps — driving setState at 60fps
      // re-rendered the whole tree per frame for no visible gain.
      if (now - lastStateAt > 100 || p >= 1) {
        lastStateAt = now;
        setProgress(p);
      }
      draw(p);
      if (p < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        setPlaying(false);
      }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      alive = false;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [playing, speed, draw]);

  // Paint whenever progress is set outside the play loop (scrub, mount, end).
  useEffect(() => {
    if (!playing) draw(progress);
  }, [progress, playing, draw]);

  // Redraw on container resize — the canvas backing store is sized in draw(),
  // so without this a finished chart went stretched/blurry on window resize.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => draw(progressRef.current));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [draw]);

  const cutoffTs = t0 + (t1 - t0) * progress;
  const live = runningPnl(data.trades, cutoffTs);
  const seen = data.trades.filter((t) => t.ts <= cutoffTs).length;
  const finalKnown = data.realizedPnl;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="terminal-title text-muted-foreground">
          ${data.symbol} ·{" "}
          {data.truncated
            ? `first ${data.trades.length} of ${data.totalTradeCount.toLocaleString()} trades`
            : `${data.trades.length} trades`}
          {data.intervalSec > 0 ? ` · ${data.intervalSec / 60}m candles` : ""}
        </p>
        <p className="num text-[22px] font-semibold leading-none">
          <span
            className={
              live.realized > 0
                ? "text-positive-text"
                : live.realized < 0
                  ? "text-negative-text"
                  : "text-muted-foreground"
            }
          >
            {live.scored > 0
              ? `${live.realized >= 0 ? "+" : "−"}${formatUsdCompact(Math.abs(live.realized))}`
              : EM_DASH}
          </span>
          <span className="ml-2 align-middle text-[11px] font-normal text-muted-foreground">
            realized · {seen}/{data.trades.length} trades
          </span>
        </p>
      </div>

      <div className="rounded-lg border border-border bg-card p-2">
        <canvas ref={canvasRef} className="h-[320px] w-full" aria-label="Trade replay chart" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            if (progressRef.current >= 1) {
              progressRef.current = 0;
              setProgress(0);
            }
            setPlaying((v) => !v);
          }}
          className="num rounded border border-primary/40 bg-primary/[0.08] px-3 py-1 text-[12px] font-semibold text-primary transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {playing ? "Pause" : progress >= 1 ? "Replay" : "Play"}
        </button>
        {[1, 2, 4].map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setSpeed(s)}
            aria-pressed={speed === s}
            className={`num rounded border px-2 py-1 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              speed === s
                ? "border-foreground/40 text-foreground"
                : "border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {s}x
          </button>
        ))}
        <input
          type="range"
          min={0}
          max={1000}
          value={Math.round(progress * 1000)}
          onChange={(e) => {
            setPlaying(false);
            const p = Number(e.target.value) / 1000;
            progressRef.current = p;
            setProgress(p);
          }}
          aria-label="Scrub replay"
          className="min-w-[140px] flex-1 accent-[var(--primary)]"
        />
        {reducedMotion ? (
          <span className="text-[10px] text-muted-foreground">autoplay off (reduced motion)</span>
        ) : null}
      </div>

      {/* Which number is canonical, stated whenever the animated one is not.
          Three separate honesty cases, each in its own words. */}
      {data.truncated ? (
        <p className="text-[10px] leading-snug text-muted-foreground">
          This replay carries the position&apos;s FIRST {data.trades.length} trades —{" "}
          {(data.totalTradeCount - data.trades.length).toLocaleString()} newer trades (including
          any exit) are beyond the replay cap. The verified total below covers all of them.
        </p>
      ) : null}
      {finalKnown != null ? (
        <p className="text-[10px] leading-snug text-muted-foreground">
          Verified total for this token:{" "}
          <span className={finalKnown >= 0 ? "text-positive-text" : "text-negative-text"}>
            {finalKnown >= 0 ? "+" : "−"}
            {formatUsdCompact(Math.abs(finalKnown))}
          </span>
          {data.staleTotal
            ? " — currently understated: some trades arrived out of order and were refused rather than guessed at; a history rebuild restores them."
            : Math.abs(finalKnown - live.realized) > Math.max(1, Math.abs(finalKnown) * 0.01) &&
                progress >= 1
              ? " — the canonical figure; the animated counter covers only the replayed, priceable trades."
              : ""}
        </p>
      ) : live.scored > 0 ? (
        <p className="text-[10px] leading-snug text-muted-foreground">
          No verified board total exists for this token — the animated figure covers the replayed
          trades only and is not a verified result.
        </p>
      ) : null}

      {/* Receipts. */}
      <div className="rounded border border-border bg-card px-3 py-2">
        <p className="terminal-title mb-1 text-muted-foreground">
          Receipts · {shortenAddress(trader, 6)}
        </p>
        <ul className="max-h-40 space-y-0.5 overflow-y-auto">
          {data.trades.map((t) => (
            <li
              key={`${t.txHash}-${t.ts}`}
              className={`flex items-baseline justify-between gap-3 text-[11px] ${
                t.ts <= cutoffTs ? "" : "opacity-35"
              }`}
            >
              <span className="num min-w-0 truncate">
                <span className={t.side === "buy" ? "text-positive-text" : "text-negative-text"}>
                  {t.side === "buy" ? "BUY" : "SELL"}
                </span>{" "}
                <span className="text-foreground/80">
                  {t.amountUsd != null ? formatUsdCompact(t.amountUsd) : EM_DASH}
                </span>
              </span>
              <Link
                href={`/explorer/tx/${t.txHash}`}
                className="num shrink-0 text-primary/80 transition-colors hover:text-primary"
              >
                tx ↗
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
