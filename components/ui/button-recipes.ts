/**
 * Shared outline-button recipes (docs/AURORA.md → Component grammar: sentence
 * case, tokens only, no fill at rest).
 *
 * These live here rather than in a component because the DeFi pools table and
 * the screener's Live DEX Tokens table are meant to read as the same organism —
 * one row action pair, one hover behavior. Sizing (height, padding, type scale)
 * stays at the call site; only the voice is shared.
 */

/** Everything an outline button is except the colour of its label. */
const outlineBase =
  "inline-flex items-center justify-center rounded border border-btn/50 bg-transparent font-semibold transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/** Row action that commits — orange border, ignites on approach. */
export const btnPrimaryOutline = `${outlineBase} text-btn-ink`;

/**
 * The "Add liquidity" row action specifically.
 *
 * Identical to the primary outline except its label reads `--row-add-ink`, which
 * falls back to `--btn-ink` — so by default this IS the primary outline, in
 * every theme. The indirection exists because `--btn-ink` is read by every
 * outline button in the app (swap CTA, profile, guild, friends, setup…), making
 * it the wrong lever for quieting one control: a theme wanting a softer "Add"
 * would drag all of them with it. Themes override the narrow var instead.
 */
export const btnRowAdd = `${outlineBase} text-row-add-ink`;

/**
 * Row action that navigates — quiet filled chip at rest, igniting to the brand
 * on approach exactly like the primary above. The two stay distinct where it
 * matters (rest: filled + hairline border vs. bare + brand border); on hover
 * both light up, because a pointer over a control should get the same answer
 * everywhere. Previously this only nudged its background a shade, which read as
 * dead next to the primary sitting beside it.
 */
export const btnSecondary =
  "inline-flex items-center justify-center rounded border border-border bg-secondary/50 font-semibold text-foreground transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
