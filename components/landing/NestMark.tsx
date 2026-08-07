import { twMerge } from "tailwind-merge";

/** The Nest bowl + egg mark, drawn once, reused everywhere on the landing. */
export function NestMark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <ellipse cx="12" cy="10" rx="3" ry="3.5" />
      <path d="M4 14c2 3 5 4.5 8 4.5s6-1.5 8-4.5" />
      <path d="M5.5 16.5c1.5 1.2 3.8 2 6.5 2s5-0.8 6.5-2" />
    </svg>
  );
}

/** Tiny egg-shaped status dot — the terminal's brand signature. */
export function EggDot({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      className={twMerge(
        "h-2.5 w-2 shrink-0 text-[hsl(var(--success)/0.9)]",
        className,
      )}
      viewBox="0 0 8 10"
    >
      <ellipse cx="4" cy="5" rx="2.5" ry="3.2" fill="currentColor" />
    </svg>
  );
}

/** Outlined egg glyph used in the proverb kicker. */
export function EggGlyph({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      className={className}
      viewBox="0 0 10 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <path d="M5 1C7.5 1 9 4.2 9 7a4 4 0 1 1-8 0C1 4.2 2.5 1 5 1Z" />
    </svg>
  );
}
