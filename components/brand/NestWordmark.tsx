import { twMerge } from "tailwind-merge";

/**
 * The "nest" wordmark, set LIVE in Satoshi Bold — the same face as the rest of
 * the UI.
 *
 * History: the previous mark shipped as a PNG mask of the old lockup's custom
 * letterforms (not a typeface we carry). That lockup retired with the old logo
 * (2026-08-21 brand refresh), and beside the new mark the app's own Satoshi is
 * the wordmark — so this went back to real text: it inherits the active
 * theme's colour like any `text-*` element, stays crisp at every density, and
 * needs no artwork regenerated when the brand tweaks.
 *
 * Lowercase and the tight tracking are the mark's fixed traits and live here;
 * callers set COLOUR (`text-*`) and may override the 24px default size with a
 * font-size utility.
 *
 * Still decorative by convention — links that carry it keep naming themselves
 * with `aria-label`, so the word stays `aria-hidden`.
 */
export function NestWordmark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={twMerge(
        "inline-block select-none font-sans text-[24px] font-bold lowercase leading-none tracking-[-0.02em]",
        className,
      )}
    >
      nest
    </span>
  );
}
