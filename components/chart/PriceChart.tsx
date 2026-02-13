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

export function PriceChart({ data, height = 320, onHeightChange }: PriceChartProps & { onHeightChange?: (h: number) => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const chartRef = useRef<{ remove: () => void; resize: (h: number, w?: number) => void } | null>(null);

  const getColors = useCallback(() => {
    const textColor = resolveCssColor("var(--muted-foreground)", "#888");
    const borderColor = resolveCssColor("var(--border)", "#333");
    return { textColor, borderColor };
  }, []);

  // Create / recreate chart when data or colors change
  useEffect(() => {
    if (!mounted || !containerRef.current || data.length === 0) return;
    let disposed = false;
    const el = containerRef.current;
    import("lightweight-charts").then(({ createChart }) => {
      if (disposed) return;
      if (!el) return;
      const { textColor, borderColor } = getColors();

      const sorted = [...data]
        .map((c) => ({
          time: c.time as import("lightweight-charts").UTCTimestamp,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }))
        .sort((a, b) => (a.time as number) - (b.time as number));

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
      const series = chartImpl.addCandlestickSeries({
        upColor: "#22c55e",
        downColor: "#ef4444",
        wickUpColor: "#22c55e",
        wickDownColor: "#ef4444",
        borderVisible: false,
      });
      series.setData(sorted);

      // Show the most recent ~80 bars by default instead of fully zoomed out
      const barsToShow = Math.min(80, sorted.length);
      if (sorted.length > barsToShow) {
        const fromIndex = sorted.length - barsToShow;
        chartImpl.timeScale().setVisibleRange({
          from: sorted[fromIndex].time,
          to: sorted[sorted.length - 1].time,
        });
      } else {
        chartImpl.timeScale().fitContent();
      }
      const onResize = () => {
        if (el) chartImpl.applyOptions({ width: el.clientWidth });
      };
      window.addEventListener("resize", onResize);
      chartRef.current = {
        remove: () => { window.removeEventListener("resize", onResize); chartImpl.remove(); },
        resize: (h: number, w?: number) => {
          chartImpl.applyOptions({ height: h, width: w ?? el.clientWidth });
        },
      };
    }).catch((err) => {
      console.error("Failed to load chart:", err);
    });
    return () => {
      disposed = true;
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
    };
  }, [mounted, data, height, getColors]);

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
        className="rounded-lg border border-border flex items-center justify-center text-muted-foreground"
        style={{ height }}
      >
        No candle data
      </div>
    );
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
