"use client";

import { createPortal } from "react-dom";
import { copyText } from "@/lib/clipboard";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { toast } from "@/components/ui/Toaster";
import {
  buildPairShareCardSvg,
  buildShareCardText,
  bytesToBase64,
  tripleToHsl,
  type ShareCardData,
  type ShareCardStat,
  type ShareCardTheme,
} from "@/lib/share-card";

/**
 * ShareCardDialog — the pair masthead's "Share" action (docs/AURORA.md →
 * WAVE 6 "share cards"; "New features" P2 "Shareable cards").
 *
 * A styled-DOM card preview on an L3 modal (grammar: solid popover, hairline,
 * the system's one shadow, blurred backdrop, Esc closes), with two real
 * controls: copy and download. Copy is canvas-free — the card re-renders as a
 * self-contained SVG (lib/share-card) and lands on the clipboard as
 * image/svg+xml where the browser supports it; otherwise the button becomes
 * "Copy as text" and writes the mono summary while the preview stays the
 * visual card. Download always ships the SVG.
 *
 * Sanctioned exceptions carried here on purpose:
 *  - Clash numerals (font-display) — the leash admits the share card as a
 *    marketing artifact's featured numbers (aurora-lint allowlist entry).
 *  - The bowl WATERMARK at ≤4% opacity — the one watermark surface in the
 *    system. The Wave-2 ruling dropped the pair-page watermark because UI
 *    may not wear decoration; this card is a marketing artifact, not a UI
 *    surface, and it wears the BRAND mark (bowl), never the token logo.
 *
 * The export resolves live theme tokens (computed style off the mounted
 * card) into literal colors — the artifact leaves the page, so vars would
 * dangle. Components stay token-pure; no color literals live here.
 *
 * Portaled to <body>: the pair page's .page-enter wrapper retains a
 * transform (fill: both), which would turn a fixed overlay into an
 * absolutely-positioned one. The governed token accent therefore arrives as
 * a prop and is re-declared inline on the card root.
 */

export interface ShareCardDialogProps {
  baseSymbol: string;
  quoteSymbol: string;
  /** Preformatted masthead price (em dash when unknown — never a skeleton). */
  priceText: string;
  /** Preformatted 24h delta (sign always present; em dash when unknown). */
  deltaText: string;
  deltaDirection: "up" | "down" | "flat";
  /** ×-multiplier (moonshot) notation engaged — gold, per the delta rules. */
  deltaMultiplier: boolean;
  /** Real stats only (TVL, volume…) — missing values are omitted upstream. */
  stats: ShareCardStat[];
  /** URL-encoded pool id (the /pair/<id> segment). */
  poolAddress: string;
  /** The governed --token-accent value for this pair (triple or var()). */
  tokenAccent: string;
  onClose: () => void;
}

/** The delta's voice, as tokens for the DOM preview + var names for export. */
function deltaVoice(direction: "up" | "down" | "flat", multiplier: boolean): {
  className: string;
  varName: string;
} {
  if (multiplier) return { className: "text-gold", varName: "--gold" };
  if (direction === "up") return { className: "text-positive-text", varName: "--positive-text" };
  if (direction === "down") return { className: "text-negative-text", varName: "--negative-text" };
  return { className: "text-muted-foreground", varName: "--muted-foreground" };
}

/** First family of a computed font-family list, unquoted. */
function primaryFamily(list: string): string {
  return (list.split(",")[0] ?? "").trim().replace(/^["']|["']$/g, "");
}

/** Per-face and total budgets for embedded fonts (the SVG must stay light). */
const FONT_FACE_MAX_BYTES = 300_000;
const FONT_TOTAL_MAX_BYTES = 1_000_000;

/**
 * Inline the page's @font-face rules for the given computed families as
 * data: URIs, so the exported artifact carries its own type. Best-effort:
 * any failure (cross-origin sheet, fetch miss, oversized file) just skips —
 * the SVG then falls back through its font stack.
 */
async function collectFontFaceCss(familyLists: string[]): Promise<string> {
  const wanted = new Set(familyLists.map(primaryFamily).filter(Boolean));
  if (wanted.size === 0) return "";
  const faces: string[] = [];
  let total = 0;
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // cross-origin stylesheet
    }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      const family = primaryFamily(rule.style.getPropertyValue("font-family"));
      if (!wanted.has(family)) continue;
      const src = rule.style.getPropertyValue("src");
      const url = src.match(/url\((["']?)([^)"']+)\1\)/)?.[2];
      if (!url || url.startsWith("data:")) continue;
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > FONT_FACE_MAX_BYTES) continue;
        if (total + bytes.byteLength > FONT_TOTAL_MAX_BYTES) continue;
        total += bytes.byteLength;
        const weight = rule.style.getPropertyValue("font-weight").trim() || "400";
        const style = rule.style.getPropertyValue("font-style").trim() || "normal";
        faces.push(
          `@font-face{font-family:"${family}";font-weight:${weight};font-style:${style};src:url(data:font/woff2;base64,${bytesToBase64(bytes)}) format("woff2")}`
        );
      } catch {
        /* skip this face */
      }
    }
  }
  return faces.join("");
}

export function ShareCardDialog({
  baseSymbol,
  quoteSymbol,
  priceText,
  deltaText,
  deltaDirection,
  deltaMultiplier,
  stats,
  poolAddress,
  tokenAccent,
  onClose,
}: ShareCardDialogProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const priceRef = useRef<HTMLSpanElement>(null);
  const monoRef = useRef<HTMLSpanElement>(null);
  const [busy, setBusy] = useState<"copy" | "download" | null>(null);
  // Feature-detected copy mode — the button says what it will actually do.
  const [copyMode, setCopyMode] = useState<"image" | "text">("text");

  const delta = deltaVoice(deltaDirection, deltaMultiplier);

  // Captured once per open: the artifact is a snapshot, not a live surface.
  const timestampText = useMemo(() => {
    const iso = new Date().toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  }, []);
  const footerUrl = useMemo(
    () =>
      typeof window === "undefined"
        ? `/pair/${poolAddress}`
        : `${window.location.host}/pair/${poolAddress}`,
    [poolAddress]
  );

  useEffect(() => {
    const supports = (
      typeof ClipboardItem !== "undefined"
        ? (ClipboardItem as unknown as { supports?: (type: string) => boolean })
        : undefined
    )?.supports;
    if (
      typeof supports === "function" &&
      supports("image/svg+xml") &&
      typeof navigator.clipboard?.write === "function"
    ) {
      setCopyMode("image");
    }
  }, []);

  // L3 grammar: Esc always closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const cardData = useCallback(
    (): ShareCardData => ({
      baseSymbol,
      quoteSymbol,
      priceText,
      deltaText,
      stats,
      footerUrl,
      timestampText,
    }),
    [baseSymbol, quoteSymbol, priceText, deltaText, stats, footerUrl, timestampText]
  );

  /** Resolve the live theme off the mounted card into export literals. */
  const resolveTheme = useCallback(
    async (embedFonts: boolean): Promise<ShareCardTheme> => {
      const card = cardRef.current;
      const styles = card ? getComputedStyle(card) : null;
      const read = (name: string, fallback: string) =>
        tripleToHsl(styles?.getPropertyValue(name), fallback);
      const foreground = read("--foreground", "black");
      const displayFamily = priceRef.current
        ? getComputedStyle(priceRef.current).fontFamily
        : "ui-sans-serif";
      const monoFamily = monoRef.current
        ? getComputedStyle(monoRef.current).fontFamily
        : "ui-monospace, monospace";
      const sansFamily = styles?.fontFamily || "ui-sans-serif";
      return {
        background: read("--card", "white"),
        foreground,
        muted: read("--muted-foreground", "gray"),
        border: read("--border", "gray"),
        // The accent may resolve to the primary fallback var — computed style
        // substitutes it either way.
        accent: read("--token-accent", read("--primary", foreground)),
        delta: read(delta.varName, foreground),
        displayFamily,
        monoFamily,
        sansFamily,
        fontCss: embedFonts
          ? await collectFontFaceCss([
              displayFamily,
              monoFamily,
              sansFamily,
            ]).catch(() => "")
          : "",
      };
    },
    [delta.varName]
  );

  const buildSvg = useCallback(
    async () => buildPairShareCardSvg(cardData(), await resolveTheme(true)),
    [cardData, resolveTheme]
  );

  const onCopy = useCallback(async () => {
    if (busy) return;
    setBusy("copy");
    try {
      if (copyMode === "image") {
        const svg = await buildSvg();
        const blob = new Blob([svg], { type: "image/svg+xml" });
        await navigator.clipboard.write([
          new ClipboardItem({ "image/svg+xml": blob }),
        ]);
        toast({
          kind: "confirm",
          label: "Share card copied",
          message: `${baseSymbol}/${quoteSymbol} is on your clipboard as an image.`,
        });
      } else {
        await copyText(buildShareCardText(cardData()));
        toast({
          kind: "info",
          label: "Copied as text",
          message:
            "This browser can't take SVG images on the clipboard — the card copied as text.",
        });
      }
    } catch {
      toast({
        kind: "error",
        label: "Copy failed",
        message: "The clipboard refused the share card.",
      });
    } finally {
      setBusy(null);
    }
  }, [busy, copyMode, buildSvg, cardData, baseSymbol, quoteSymbol]);

  const onDownload = useCallback(async () => {
    if (busy) return;
    setBusy("download");
    try {
      const svg = await buildSvg();
      const blob = new Blob([svg], { type: "image/svg+xml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `nest-${baseSymbol}-${quoteSymbol}-card.svg`.replace(/[^\w.-]+/g, "-");
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      toast({
        kind: "error",
        label: "Download failed",
        message: "The share card couldn't be assembled.",
      });
    } finally {
      setBusy(null);
    }
  }, [busy, buildSvg, baseSymbol, quoteSymbol]);

  const spinner = (
    <span
      aria-hidden
      className="h-3.5 w-3.5 rounded-full border-[1.5px] border-primary-foreground/30 border-t-primary-foreground motion-safe:animate-spin"
    />
  );

  return createPortal(
    <div className="fixed inset-0 z-[100]">
      <button
        type="button"
        aria-label="Close share card"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 h-full w-full cursor-default bg-black/60 backdrop-blur-sm"
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Share card for ${baseSymbol} / ${quoteSymbol}`}
          // animate-palette-in is reduced-motion-gated in globals.css (the
          // reduce block ships the opacity-only variant) — no JS guard needed.
          className="animate-palette-in pointer-events-auto flex w-full max-w-2xl flex-col overflow-hidden rounded border border-border bg-popover shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)]"
        >
          <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
            <h2 className="text-[16px] font-semibold text-foreground">Share card</h2>
            <span className="num text-[10px] text-muted-foreground">
              {baseSymbol}/{quoteSymbol} · 1200×630
            </span>
          </header>

          <div className="p-4">
            {/* The styled-DOM card — the preview IS the artifact's design.
                Token accent re-declared here (portal breaks inheritance). */}
            <div
              ref={cardRef}
              style={{ "--token-accent": tokenAccent } as CSSProperties}
              className="relative aspect-[1200/630] w-full select-none overflow-hidden rounded border border-border bg-card"
            >
              {/* Bowl watermark — the one sanctioned watermark surface, ≤4%. */}
              <svg
                aria-hidden
                viewBox="0 0 48 48"
                className="pointer-events-none absolute -bottom-[9%] left-[58%] h-[64%] w-auto text-foreground opacity-[0.04]"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeLinecap="round"
              >
                <path d="M7 19a17 17 0 0 0 34 0" />
                <path d="M7 19h34" />
              </svg>

              <div className="flex h-full flex-col justify-between p-[5.5%]">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="terminal-title">Nest · market card</span>
                  <span ref={monoRef} className="num text-[10px] text-muted-foreground">
                    {timestampText}
                  </span>
                </div>

                <div className="min-w-0">
                  <p className="truncate text-[22px] font-semibold leading-tight text-foreground">
                    <span className="underline decoration-token-accent decoration-2 underline-offset-4">
                      {baseSymbol}
                    </span>
                    <span className="text-muted-foreground/60"> / {quoteSymbol}</span>
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    {/* Clash numerals — the marketing artifact's featured
                        numbers (leash-sanctioned surface, ≥20px). */}
                    <span
                      ref={priceRef}
                      className="font-display text-[52px] font-semibold leading-none text-foreground"
                    >
                      {priceText}
                    </span>
                    <span
                      className={`font-display text-[24px] font-medium leading-none ${delta.className}`}
                      title="24h change"
                    >
                      {deltaText}
                    </span>
                  </div>
                </div>

                <div>
                  {stats.length ? (
                    <div className="mb-3 grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-4">
                      {stats.slice(0, 4).map((stat) => (
                        <div key={stat.label} className="min-w-0">
                          <p className="font-mono text-[8px] uppercase tracking-[0.12em] text-muted-foreground">
                            {stat.label}
                          </p>
                          <p className="num truncate text-[14px] font-medium text-foreground">
                            {stat.value}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <div className="flex items-baseline justify-between gap-3 border-t border-border pt-2.5">
                    <span className="num min-w-0 truncate text-[10px] text-muted-foreground">
                      {footerUrl}
                    </span>
                    <span className="shrink-0 text-[11px] font-semibold text-foreground">
                      Nest
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <p className="num mt-2 text-[10px] text-muted-foreground/70">
              {copyMode === "image"
                ? "Copies as a self-contained SVG image."
                : "This browser can't put SVG images on the clipboard — copy falls back to text; download still ships the image."}
            </p>
          </div>

          <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
            <button
              type="button"
              onClick={onClose}
              className="h-9 rounded px-4 text-[13px] font-semibold text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px"
            >
              Close
            </button>
            <button
              type="button"
              onClick={onDownload}
              disabled={busy != null}
              className="inline-flex h-9 items-center gap-1.5 rounded border border-border bg-secondary/50 px-4 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
            >
              {busy === "download" ? (
                <span
                  aria-hidden
                  className="h-3.5 w-3.5 rounded-full border-[1.5px] border-muted-foreground/40 border-t-foreground motion-safe:animate-spin"
                />
              ) : null}
              Download SVG
            </button>
            <button
              type="button"
              onClick={onCopy}
              disabled={busy != null}
              className="inline-flex h-9 items-center gap-1.5 rounded border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
            >
              {busy === "copy" ? spinner : null}
              {copyMode === "image" ? "Copy image" : "Copy as text"}
            </button>
          </footer>
        </div>
      </div>
    </div>,
    document.body
  );
}
