/**
 * share-card — the pair share card's canvas-free SVG builder (docs/AURORA.md
 * → "Rollout waves" WAVE 6 "share cards"; "New features" P2 "Shareable
 * cards: pair/P&L styled-DOM cards (Clash numerals, token-accent, bowl
 * watermark) with copy-as-image — the growth loop").
 *
 * This module is pure string assembly — no DOM, no canvas, no dependencies —
 * so it is node-testable (share-card.test.ts) and the component layer
 * (components/pair/ShareCardDialog.tsx) only resolves live theme values and
 * hands them in. All colors arrive RESOLVED (the exported artifact leaves the
 * page, so CSS vars would dangle); the dialog reads them off computed style,
 * keeping components token-pure.
 *
 * Watermark ruling (amended spec): the share card is the ONE sanctioned
 * watermark surface. The Wave-2 token-accent ruling dropped the pair-page
 * watermark because a UI surface may not wear decoration — this card is a
 * MARKETING artifact, not chrome, and it wears the BOWL (the brand mark, not
 * the token logo) at ≤ 4% opacity, hard-clamped here so no caller can exceed
 * the ceiling.
 */

export const SHARE_CARD_WIDTH = 1200;
export const SHARE_CARD_HEIGHT = 630;

/** The bowl may never exceed 4% opacity — clamped, not trusted. */
export const SHARE_CARD_WATERMARK_MAX_OPACITY = 0.04;

/** At most this many stat columns render (the grid has four slots). */
export const SHARE_CARD_MAX_STATS = 4;

export interface ShareCardStat {
  label: string;
  value: string;
}

export interface ShareCardData {
  baseSymbol: string;
  quoteSymbol: string;
  /** Preformatted price ("$0.0052") — or the em dash when unknown. */
  priceText: string;
  /** Preformatted signed delta ("+4.2%", "−12%", "×12.4", em dash). */
  deltaText: string;
  /** Real stats only — missing values are omitted by the caller, never faked. */
  stats: ShareCardStat[];
  /** Display URL ("nest.example/pair/HOOD-USDC"). */
  footerUrl: string;
  /** Mono timestamp ("2026-08-07 14:03 UTC"). */
  timestampText: string;
}

/** Every color RESOLVED to a literal (e.g. "hsl(225 30% 7%)"). */
export interface ShareCardTheme {
  background: string;
  foreground: string;
  muted: string;
  border: string;
  /** The governed token accent (identity underline only). */
  accent: string;
  /** The delta's market color (positive-text / negative-text / muted / gold). */
  delta: string;
  /** Font stacks as computed by the page. */
  displayFamily: string;
  monoFamily: string;
  sansFamily: string;
  /**
   * Optional embedded @font-face CSS (data: URIs) so the display voice
   * travels with the artifact. Dropped if it smells like markup.
   */
  fontCss?: string;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function clampWatermarkOpacity(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return SHARE_CARD_WATERMARK_MAX_OPACITY;
  }
  return Math.min(value, SHARE_CARD_WATERMARK_MAX_OPACITY);
}

interface TextSpec {
  x: number;
  y: number;
  size: number;
  family: string;
  fill: string;
  content: string;
  weight?: number;
  anchor?: "start" | "end";
  spacing?: number;
}

function textEl(spec: TextSpec): string {
  const attrs = [
    `x="${spec.x}"`,
    `y="${spec.y}"`,
    `font-size="${spec.size}"`,
    `font-family="${escapeXml(spec.family)}"`,
    `fill="${escapeXml(spec.fill)}"`,
  ];
  if (spec.weight) attrs.push(`font-weight="${spec.weight}"`);
  if (spec.anchor === "end") attrs.push(`text-anchor="end"`);
  if (spec.spacing) attrs.push(`letter-spacing="${spec.spacing}"`);
  return `<text ${attrs.join(" ")}>${spec.content}</text>`;
}

/** Rough glyph-width factor for the identity underline (decorative only). */
const UNDERLINE_EM = 0.62;

/**
 * Assemble the 1200×630 share card. Mirrors the styled-DOM preview: mono
 * furniture, sans identity with the token-accent underline, Clash (display)
 * numerals for the featured price + delta, four mono stat slots, bowl
 * watermark under everything but the ground.
 */
export function buildPairShareCardSvg(
  data: ShareCardData,
  theme: ShareCardTheme,
  options?: { watermarkOpacity?: number }
): string {
  const W = SHARE_CARD_WIDTH;
  const H = SHARE_CARD_HEIGHT;
  const M = 72; // margin
  const right = W - M;
  const watermark = clampWatermarkOpacity(options?.watermarkOpacity);

  const base = escapeXml(data.baseSymbol);
  const quote = escapeXml(data.quoteSymbol);

  // Embedded font CSS travels only when it is plain CSS (data: URIs contain
  // no markup); anything with an angle bracket is dropped, not escaped.
  const fontCss = theme.fontCss && !theme.fontCss.includes("<") ? theme.fontCss : "";

  const underlineWidth = Math.max(
    24,
    Math.round(data.baseSymbol.length * 46 * UNDERLINE_EM)
  );

  const stats = data.stats.slice(0, SHARE_CARD_MAX_STATS);
  const statCols = stats
    .map((stat, i) => {
      const x = M + i * 264;
      return [
        textEl({
          x,
          y: 486,
          size: 17,
          family: theme.monoFamily,
          fill: theme.muted,
          spacing: 2,
          content: escapeXml(stat.label.toUpperCase()),
        }),
        textEl({
          x,
          y: 528,
          size: 34,
          family: theme.monoFamily,
          fill: theme.foreground,
          weight: 500,
          content: escapeXml(stat.value),
        }),
      ].join("");
    })
    .join("");

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    fontCss ? `<defs><style>${fontCss}</style></defs>` : "",
    // L1 ground + hairline (the machine: flat, bordered, no glow).
    `<rect width="${W}" height="${H}" fill="${escapeXml(theme.background)}"/>`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="${escapeXml(theme.border)}"/>`,
    // The bowl watermark — brand mark, single stroke, ≤ 4% (clamped above).
    `<g transform="translate(760 210) scale(11)" opacity="${watermark}" fill="none" stroke="${escapeXml(theme.foreground)}" stroke-width="1.5" stroke-linecap="round">`,
    `<path d="M7 19a17 17 0 0 0 34 0"/><path d="M7 19h34"/>`,
    `</g>`,
    // Furniture row — mono micro-label voice.
    textEl({
      x: M,
      y: 96,
      size: 20,
      family: theme.monoFamily,
      fill: theme.muted,
      spacing: 3,
      content: "NEST · MARKET CARD",
    }),
    textEl({
      x: right,
      y: 96,
      size: 20,
      family: theme.monoFamily,
      fill: theme.muted,
      anchor: "end",
      content: escapeXml(data.timestampText),
    }),
    // Identity — sans, base symbol underlined in the governed token accent.
    `<text x="${M}" y="190" font-size="46" font-family="${escapeXml(theme.sansFamily)}" font-weight="600" fill="${escapeXml(theme.foreground)}">${base}<tspan fill="${escapeXml(theme.muted)}"> / ${quote}</tspan></text>`,
    `<rect x="${M}" y="204" width="${underlineWidth}" height="4" fill="${escapeXml(theme.accent)}"/>`,
    // The featured numerals — display (Clash) voice, delta in market color.
    textEl({
      x: M,
      y: 392,
      size: 128,
      family: theme.displayFamily,
      fill: theme.foreground,
      weight: 600,
      content: escapeXml(data.priceText),
    }),
    textEl({
      x: right,
      y: 392,
      size: 54,
      family: theme.displayFamily,
      fill: theme.delta,
      weight: 500,
      anchor: "end",
      content: escapeXml(data.deltaText),
    }),
    statCols,
    `<line x1="${M}" y1="560" x2="${right}" y2="560" stroke="${escapeXml(theme.border)}"/>`,
    textEl({
      x: M,
      y: 600,
      size: 20,
      family: theme.monoFamily,
      fill: theme.muted,
      content: escapeXml(data.footerUrl),
    }),
    textEl({
      x: right,
      y: 600,
      size: 22,
      family: theme.sansFamily,
      fill: theme.foreground,
      weight: 600,
      anchor: "end",
      content: "Nest",
    }),
    `</svg>`,
  ].join("");
}

/**
 * Bare "H S% L%" triple → legacy comma HSL ("hsl(225, 30%, 7%)"). The
 * exported SVG leaves the browser, and comma syntax is what non-browser SVG
 * consumers reliably parse. Unparseable input yields the caller's fallback.
 */
export function tripleToHsl(triple: string | null | undefined, fallback: string): string {
  const m = triple?.trim().match(/^(-?[\d.]+)\s+([\d.]+%)\s+([\d.]+%)$/);
  if (!m) return fallback;
  return `hsl(${m[1]}, ${m[2]}, ${m[3]})`;
}

/** Standard (padded) base64 for data: URIs — env-agnostic, dependency-free. */
export function bytesToBase64(bytes: Uint8Array): string {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : null;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : null;
    out += ALPHABET[b0 >> 2];
    out += ALPHABET[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 == null ? "=" : ALPHABET[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 == null ? "=" : ALPHABET[b2 & 63];
  }
  return out;
}

/** Plain-text fallback for clipboards that cannot take SVG images. */
export function buildShareCardText(data: ShareCardData): string {
  const stats = data.stats
    .slice(0, SHARE_CARD_MAX_STATS)
    .map((s) => `${s.label} ${s.value}`)
    .join(" · ");
  return [
    `${data.baseSymbol}/${data.quoteSymbol} on Nest — ${data.priceText} (${data.deltaText} 24h)`,
    stats,
    data.footerUrl,
  ]
    .filter(Boolean)
    .join("\n");
}
