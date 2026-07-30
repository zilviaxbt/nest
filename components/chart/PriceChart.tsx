"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import type { Candle } from "@/lib/types";

type PriceChartProps = {
  data: Candle[];
  height?: number;
  interval?: string;
};

/** Convert HSL components "215 14% 50%" to a hex color string for canvas libraries. */
function hslToHex(h: number, s: number, l: number): string {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** Resolve a CSS variable (e.g. "var(--border)") to a hex color for canvas use. */
function resolveCssColor(varExpr: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  try {
    const match = varExpr.match(/var\(--([^)]+)\)/);
    if (!match) return varExpr;
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(`--${match[1]}`)
      .trim();
    if (!raw) return fallback;
    // If already hex or rgb, return as-is
    if (raw.startsWith("#") || raw.startsWith("rgb")) return raw;
    // Parse HSL components like "215 14% 50%"
    const parts = raw.match(/([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/);
    if (parts) {
      return hslToHex(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function PriceChart({
  data,
  height = 320,
  onHeightChange,
  bare = false,
  onNeedOlder,
}: PriceChartProps & {
  onHeightChange?: (h: number) => void;
  bare?: boolean;
  /** Called when the user pans/zooms near the left edge — load older history. */
  onNeedOlder?: () => void;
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
    setBars: (
      bars: Array<{
        time: import("lightweight-charts").UTCTimestamp;
        open: number;
        high: number;
        low: number;
        close: number;
      }>,
      opts?: { preserveView?: boolean },
    ) => void;
  } | null>(null);
  const barCountRef = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;

  const getColors = useCallback(() => {
    const textColor = resolveCssColor("var(--muted-foreground)", "#888");
    const borderColor = resolveCssColor("var(--border)", "#333");
    return { textColor, borderColor };
  }, []);

  const toSortedBars = useCallback((candles: Candle[]) => {
    const byTime = new Map<
      number,
      {
        time: import("lightweight-charts").UTCTimestamp;
        open: number;
        high: number;
        low: number;
        close: number;
      }
    >();
    for (const c of candles) {
      if (!Number.isFinite(c.open) || !Number.isFinite(c.close) || c.open <= 0 || c.close <= 0) {
        continue;
      }
      const time = c.time as import("lightweight-charts").UTCTimestamp;
      const existing = byTime.get(c.time);
      if (!existing) {
        byTime.set(c.time, {
          time,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        });
        continue;
      }
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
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
    import("lightweight-charts").then(({ createChart }) => {
      if (disposed || !el) return;
      const { textColor, borderColor } = getColors();
      const sorted = initialBars;
      if (sorted.length === 0) return;

      const chartImpl = createChart(el, {
        width: el.clientWidth,
        height,
        layout: {
          background: { color: "transparent" },
          textColor,
        },
        grid: {
          vertLines: { color: borderColor },
          horzLines: { color: borderColor },
        },
        rightPriceScale: { borderColor },
        timeScale: {
          borderColor,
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
        upColor: "#22c55e",
        downColor: "#ef4444",
        wickUpColor: "#22c55e",
        wickDownColor: "#ef4444",
        borderVisible: false,
        priceFormat: {
          type: "price",
          precision,
          minMove,
        },
      });
      // Prefer latest candles if the parent updated while the module was loading.
      const latest = toSortedBars(dataRef.current);
      const initial = latest.length > 0 ? latest : sorted;
      series.setData(initial);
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
          barCountRef.current = bars.length;
          if (opts?.preserveView && logical && bars.length > prevCount) {
            const added = bars.length - prevCount;
            chartImpl.timeScale().setVisibleLogicalRange({
              from: logical.from + added,
              to: logical.to + added,
            });
          }
        },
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
