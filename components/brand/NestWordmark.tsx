import { twMerge } from "tailwind-merge";

/**
 * The "nest" wordmark, lifted from the logo lockup itself.
 *
 * WHY THIS IS NOT TEXT: the lockup's letterforms are not a typeface we ship —
 * the app's three faces are Satoshi, Clash Display and Geist Mono, and none of
 * them is it. Setting the word in Satoshi (what the rails did before) was
 * therefore never the logo's wordmark, only a stand-in for it.
 *
 * WHY THIS IS NOT AN <img>: the wordmark has to speak whatever colour the
 * active theme puts on it — orange under Satoshi 21, sage under Stak, cream
 * under Stak 3 — and a flat raster cannot. Drawn as a MASK, the PNG supplies
 * only the shape and `bg-current` supplies the paint, so the mark tracks
 * `text-*` exactly like the live text it replaced.
 *
 * Callers set the COLOUR (a `text-*` class) and the HEIGHT; the width follows
 * from the artwork's own 61:16 ink ratio, so the lockup can never skew.
 *
 * Decorative by construction — it is a picture of a word, so every link that
 * carries it must name itself with `aria-label`.
 */
export function NestWordmark({ className }: { className?: string }) {
  const url = "url(/brand/nest-wordmark.png)";
  return (
    <span
      aria-hidden
      className={twMerge("inline-block aspect-[61/16] bg-current", className)}
      style={{
        WebkitMaskImage: url,
        maskImage: url,
        WebkitMaskSize: "contain",
        maskSize: "contain",
        WebkitMaskRepeat: "no-repeat",
        maskRepeat: "no-repeat",
        WebkitMaskPosition: "center",
        maskPosition: "center",
      }}
    />
  );
}
