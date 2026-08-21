"use client";

/**
 * PriceChart — lightweight-charts themed per docs/AURORA.md → "Data-viz
 * rules" (CHART CHROME / CANDLES). All colors are getComputedStyle reads of
 * the theme tokens at chart creation (canvas needs concrete strings — the
 * same re-point pattern the chart always used):
 *
 *   - candles: raw --positive/--negative bodies, wicks at /70
 *   - volume bars (when the feed carries volume): positive/negative at /35,
 *     overlaid on the bottom fifth of the pane
 *   - axis text: 10px Geist Mono in --muted-foreground
 *   - gridlines: --border at /40; scale borders: --border
 *   - crosshair: 1px dashed --foreground/30, axis readout chips on
 *     --popover (the L2 surface)
 *   - last-price line: the governed token accent via the optional
 *     `accentColor` prop (a bare "H S% L%" triple or "var(--x)") — one of
 *     the pair page's three sanctioned accent surfaces
 */

import { useEffect, useRef, useState, useCallback } from "react";
import type { Candle } from "@/lib/types";

type PriceChartProps = {
  data: Candle[];
  height?: number;
  interval?: string;
};

/** Convert HSL components "215 14% 50%" (+ alpha) to hex for canvas use. */
function hslToHex(h: number, s: number, l: number, alpha = 1): string {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, "0");
  };
  const rgb = `#${f(0)}${f(8)}${f(4)}`;
  if (alpha >= 1) return rgb;
  return `${rgb}${Math.round(Math.max(0, alpha) * 255)
    .toString(16)
    .padStart(2, "0")}`;
}

/**
 * OWNER RULING (2026-08-21): the last-price line draws the theme accent a
 * shade down. The token was already correct -- it IS --primary, the same
 * orange the rest of the Satoshi chrome spends -- but the chart paints it as a
 * solid rule PLUS a filled price label, where the UI elsewhere spends it on
 * thin text and hairline borders. Identical colour, far hotter surface, so the
 * line is drawn at 85% lightness to sit back into the canvas.
 */
const LAST_PRICE_LINE_L_SCALE = 0.85;

/** Parse a bare "H S% L%" triple into a hex color, or null. */
function tripleToHex(raw: string, alpha = 1, lScale = 1): string | null {
  const parts = raw.match(/^(-?[\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/);
  if (!parts) return null;
  // lScale darkens the LIGHTNESS channel rather than compositing alpha. Alpha
  // would read darker on a near-black canvas but LIGHTER on the light theme,
  // because translucency pulls a colour toward whatever sits behind it;
  // scaling L moves it the same direction on every canvas.
  const l = Math.max(0, Math.min(100, parseFloat(parts[3]) * lScale));
  return hslToHex(parseFloat(parts[1]), parseFloat(parts[2]), l, alpha);
}

/**
 * Resolve a CSS variable (e.g. "var(--border)") to a hex color for canvas
 * libraries; optional alpha composes onto the resolved triple. The keyword
 * fallback only fires when a theme var is missing entirely.
 */
function resolveCssColor(varExpr: string, alpha = 1, fallback = "gray", lScale = 1): string {
  if (typeof window === "undefined") return fallback;
  try {
    const match = varExpr.match(/var\(--([^)]+)\)/);
    if (!match) {
      // Already a concrete value ("H S% L%", hex, rgb…)
      return tripleToHex(varExpr.trim(), alpha, lScale) ?? varExpr;
    }
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(`--${match[1]}`)
      .trim();
    if (!raw) return fallback;
    if (raw.startsWith("#") || raw.startsWith("rgb")) return raw;
    // Emitted vars can alias each other (--chart-1: var(--primary)).
    const nested = raw.match(/^var\(--([^)]+)\)$/);
    if (nested) return resolveCssColor(raw, alpha, fallback, lScale);
    return tripleToHex(raw, alpha, lScale) ?? fallback;
  } catch {
    return fallback;
  }
}

/** The data voice for axis labels — Geist Mono, read off the body font vars. */
function resolveMonoFontFamily(): string {
  const stack = 'ui-monospace, SFMono-Regular, Menlo, monospace';
  if (typeof window === "undefined") return stack;
  const geist = getComputedStyle(document.body)
    .getPropertyValue("--font-geist-mono")
    .trim();
  return geist ? `${geist}, ${stack}` : stack;
}

type SortedBar = {
  time: import("lightweight-charts").UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
};

export function PriceChart({
  data,
  height = 320,
  onHeightChange,
  bare = false,
  onNeedOlder,
  accentColor,
}: PriceChartProps & {
  onHeightChange?: (h: number) => void;
  bare?: boolean;
  /** Called when the user pans/zooms near the left edge — load older history. */
  onNeedOlder?: () => void;
  /**
   * Governed token accent for the last-price line (bare "H S% L%" triple or
   * "var(--x)"). Omit to keep lightweight-charts' bar-colored default.
   */
  accentColor?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const loadingOlderRef = useRef(false);
  const onNeedOlderRef = useRef(onNeedOlder);
  onNeedOlderRef.current = onNeedOlder;

  useEffect(() => {
    setMounted(true);
  }, []);

  const chartRef = useRef<{
    remove: () => void;
    resize: (h: number, w?: number) => void;
    setBars: (bars: SortedBar[], opts?: { preserveView?: boolean }) => void;
    setAccent: (color: string) => void;
  } | null>(null);
  const barCountRef = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;
  const accentRef = useRef(accentColor);
  accentRef.current = accentColor;

  const getColors = useCallback(() => {
    return {
      textColor: resolveCssColor("var(--muted-foreground)"),
      borderColor: resolveCssColor("var(--border)"),
      gridColor: resolveCssColor("var(--border)", 0.4),
      crosshairColor: resolveCssColor("var(--foreground)", 0.3),
      crosshairLabelBg: resolveCssColor("var(--popover)"),
      up: resolveCssColor("var(--positive)"),
      down: resolveCssColor("var(--negative)"),
      wickUp: resolveCssColor("var(--positive)", 0.7),
      wickDown: resolveCssColor("var(--negative)", 0.7),
      volUp: resolveCssColor("var(--positive)", 0.35),
      volDown: resolveCssColor("var(--negative)", 0.35),
    };
  }, []);

  const toSortedBars = useCallback((candles: Candle[]): SortedBar[] => {
    const byTime = new Map<number, SortedBar>();
    for (const c of candles) {
      if (!Number.isFinite(c.open) || !Number.isFinite(c.close) || c.open <= 0 || c.close <= 0) {
        continue;
      }
      const time = c.time as import("lightweight-charts").UTCTimestamp;
      const volume = Number.isFinite(c.volume) ? (c.volume as number) : null;
      const existing = byTime.get(c.time);
      if (!existing) {
        byTime.set(c.time, {
          time,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume,
        });
        continue;
      }
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      if (volume != null) existing.volume = (existing.volume ?? 0) + volume;
    }
    return [...byTime.values()].sort((a, b) => (a.time as number) - (b.time as number));
  }, []);

  const hasData = data.length > 0;

  // Create chart once; recreate when shell changes or we go from empty → data.
  useEffect(() => {
    if (!mounted || !containerRef.current || !hasData) return;
    let disposed = false;
    const el = containerRef.current;
    const initialBars = toSortedBars(data);
    import("lightweight-charts").then(({ createChart, LineStyle }) => {
      if (disposed || !el) return;
      const colors = getColors();
      const sorted = initialBars;
      if (sorted.length === 0) return;

      const chartImpl = createChart(el, {
        width: el.clientWidth,
        height,
        layout: {
          background: { color: "transparent" },
          textColor: colors.textColor,
          fontSize: 10,
          fontFamily: resolveMonoFontFamily(),
        },
        grid: {
          vertLines: { color: colors.gridColor },
          horzLines: { color: colors.gridColor },
        },
        crosshair: {
          vertLine: {
            color: colors.crosshairColor,
            width: 1,
            style: LineStyle.Dashed,
            labelBackgroundColor: colors.crosshairLabelBg,
          },
          horzLine: {
            color: colors.crosshairColor,
            width: 1,
            style: LineStyle.Dashed,
            labelBackgroundColor: colors.crosshairLabelBg,
          },
        },
        rightPriceScale: { borderColor: colors.borderColor },
        timeScale: {
          borderColor: colors.borderColor,
          rightOffset: 5,
          barSpacing: 8,
          timeVisible: true,
          secondsVisible: false,
        },
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: true,
        },
        handleScale: {
          axisPressedMouseMove: true,
          mouseWheel: true,
          pinch: true,
        },
      });

      const samplePrice = sorted[sorted.length - 1]?.close ?? 0;
      let minMove = 0.01;
      let precision = 2;
      if (samplePrice > 0 && samplePrice < 0.0001) {
        precision = 8;
        minMove = 0.00000001;
      } else if (samplePrice < 0.01) {
        precision = 6;
        minMove = 0.000001;
      } else if (samplePrice < 1) {
        precision = 4;
        minMove = 0.0001;
      }

      const series = chartImpl.addCandlestickSeries({
        upColor: colors.up,
        downColor: colors.down,
        wickUpColor: colors.wickUp,
        wickDownColor: colors.wickDown,
        borderVisible: false,
        priceFormat: {
          type: "price",
          precision,
          minMove,
        },
      });

      // Volume histogram — only when the feed actually carries volume.
      // Bottom-fifth overlay, direction hues at the spec's /35 alpha.
      const hasVolume = sorted.some((b) => b.volume != null && b.volume > 0);
      const volSeries = hasVolume
        ? chartImpl.addHistogramSeries({
            priceScaleId: "pair-volume",
            priceFormat: { type: "volume" },
            priceLineVisible: false,
            lastValueVisible: false,
          })
        : null;
      volSeries?.priceScale().applyOptions({
        scaleMargins: { top: 0.82, bottom: 0 },
      });
      const toVolumePoints = (bars: SortedBar[]) =>
        bars
          .filter((b) => b.volume != null && b.volume > 0)
          .map((b) => ({
            time: b.time,
            value: b.volume as number,
            color: b.close >= b.open ? colors.volUp : colors.volDown,
          }));

      const applyAccent = (color: string) => {
        const resolved = resolveCssColor(color, 1, "gray", LAST_PRICE_LINE_L_SCALE);
        series.applyOptions({ priceLineColor: resolved, priceLineWidth: 1 });
      };
      if (accentRef.current) applyAccent(accentRef.current);

      // Prefer latest candles if the parent updated while the module was loading.
      const latest = toSortedBars(dataRef.current);
      const initial = latest.length > 0 ? latest : sorted;
      series.setData(initial);
      volSeries?.setData(toVolumePoints(initial));
      barCountRef.current = initial.length;

      const barsToShow = Math.min(80, initial.length);
      if (initial.length > barsToShow) {
        const fromIndex = initial.length - barsToShow;
        chartImpl.timeScale().setVisibleRange({
          from: initial[fromIndex]!.time,
          to: initial[initial.length - 1]!.time,
        });
      } else {
        chartImpl.timeScale().fitContent();
      }

      const onRangeChange = (range: { from: number; to: number } | null) => {
        if (!range || !onNeedOlderRef.current) return;
        if (range.from < 10 && !loadingOlderRef.current) {
          loadingOlderRef.current = true;
          Promise.resolve(onNeedOlderRef.current())
            .catch(() => undefined)
            .finally(() => {
              setTimeout(() => {
                loadingOlderRef.current = false;
              }, 800);
            });
        }
      };
      chartImpl.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);

      const onResize = () => {
        if (el) chartImpl.applyOptions({ width: el.clientWidth });
      };
      window.addEventListener("resize", onResize);
      chartRef.current = {
        remove: () => {
          chartImpl.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);
          window.removeEventListener("resize", onResize);
          chartImpl.remove();
        },
        resize: (h: number, w?: number) => {
          chartImpl.applyOptions({ height: h, width: w ?? el.clientWidth });
        },
        setBars: (bars, opts) => {
          const prevCount = barCountRef.current;
          const logical = chartImpl.timeScale().getVisibleLogicalRange();
          series.setData(bars);
          volSeries?.setData(toVolumePoints(bars));
          barCountRef.current = bars.length;
          if (opts?.preserveView && logical && bars.length > prevCount) {
            const added = bars.length - prevCount;
            chartImpl.timeScale().setVisibleLogicalRange({
              from: logical.from + added,
              to: logical.to + added,
            });
          }
        },
        setAccent: applyAccent,
      };
    }).catch((err) => {
      console.error("Failed to load chart:", err);
    });
    return () => {
      disposed = true;
      barCountRef.current = 0;
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
    };
    // Recreate when shell / presence of data changes — bar updates go through setBars.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `data` content updates handled below
  }, [mounted, hasData, height, getColors, toSortedBars]);

  // Push candle updates without remounting (keeps pan/zoom; shifts range when older history prepends).
  useEffect(() => {
    if (!chartRef.current || data.length === 0) return;
    const sorted = toSortedBars(data);
    if (sorted.length === 0) return;
    const prepended = sorted.length > barCountRef.current;
    chartRef.current.setBars(sorted, { preserveView: prepended });
  }, [data, toSortedBars]);

  // Re-point the last-price line when the governed accent changes (pair
  // reverse flips the base symbol without recreating the chart).
  useEffect(() => {
    if (accentColor && chartRef.current) chartRef.current.setAccent(accentColor);
  }, [accentColor]);

  // Vertical drag-to-resize
  const handleRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handle = handleRef.current;
    if (!handle) return;
    let startY = 0;
    let startH = 0;
    let dragging = false;

    const onMouseMove = (e: MouseEvent) => {
      if (!dragging) return;
      e.preventDefault();
      const newH = Math.max(200, Math.min(900, startH + (e.clientY - startY)));
      if (chartRef.current) chartRef.current.resize(newH);
      if (containerRef.current) containerRef.current.style.height = `${newH}px`;
    };

    const onMouseUp = (e: MouseEvent) => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      const newH = Math.max(200, Math.min(900, startH + (e.clientY - startY)));
      onHeightChange?.(newH);
    };

    const onMouseDown = (e: MouseEvent) => {
      e.preventDefault();
      dragging = true;
      startY = e.clientY;
      startH = containerRef.current?.clientHeight ?? height;
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
    };

    handle.addEventListener("mousedown", onMouseDown);
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      handle.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [height, onHeightChange]);

  if (data.length === 0) {
    return (
      <div
        className={`${bare ? "" : "rounded-lg border border-border "}flex items-center justify-center text-muted-foreground text-xs`}
        style={{ height }}
      >
        No candle data
      </div>
    );
  }

  if (bare) {
    return <div ref={containerRef} style={{ height }} />;
  }

  return (
    <div className="rounded-lg border border-border overflow-hidden relative">
      <div ref={containerRef} style={{ height }} />
      {/* Vertical drag handle */}
      <div
        ref={handleRef}
        className="h-1.5 cursor-row-resize bg-border/40 hover:bg-primary/40 transition-colors flex items-center justify-center"
        title="Drag to resize vertically"
      >
        <div className="w-8 h-[2px] rounded-full bg-muted-foreground/30" />
      </div>
    </div>
  );
}
