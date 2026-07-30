"use client";

/**
 * EXPERIMENT (revertible): a small feather-drops-into-a-nest celebration that
 * plays once when a swap is confirmed. Purely decorative / non-interactive.
 */
export function FeatherDropAnimation() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10 flex items-start justify-end overflow-hidden"
    >
      <div className="relative mr-2 mt-1 h-24 w-24">
        {/* Falling feather */}
        <svg
          viewBox="0 0 24 24"
          className="animate-feather-drop absolute left-1/2 top-0 h-8 w-8 -translate-x-1/2 text-amber-300"
        >
          <path
            fill="currentColor"
            d="M20.24 3.76a5.5 5.5 0 0 0-7.78 0L5.1 11.12a4 4 0 0 0-1.05 3.86l-1.2 3.34a1 1 0 0 0 1.28 1.28l3.34-1.2a4 4 0 0 0 1.6-.4l1.2 1.2a.75.75 0 0 0 1.06-1.06l-1.05-1.05 2.02-2.02 1.34 1.34a.75.75 0 0 0 1.06-1.06l-1.34-1.34 4.58-4.58a5.5 5.5 0 0 0 0-7.78Z"
          />
          <path
            stroke="hsl(45 60% 30% / 0.7)"
            strokeWidth="0.9"
            strokeLinecap="round"
            fill="none"
            d="M18.5 5.5 6.5 17.5"
          />
        </svg>

        {/* Nest */}
        <svg
          viewBox="0 0 64 40"
          className="animate-nest-receive absolute bottom-0 left-1/2 h-10 w-16 -translate-x-1/2 text-amber-700"
        >
          <ellipse cx="32" cy="30" rx="28" ry="9" fill="hsl(28 45% 22%)" />
          <path
            d="M6 28 Q32 6 58 28 Q52 38 32 38 Q12 38 6 28 Z"
            fill="hsl(30 42% 30%)"
          />
          {[...Array(9)].map((_, i) => (
            <path
              key={i}
              d={`M${8 + i * 6} ${30 - (i % 3) * 3} q6 ${4 + (i % 2) * 4} 12 0`}
              stroke="hsl(32 40% 18%)"
              strokeWidth="1.2"
              fill="none"
              strokeLinecap="round"
            />
          ))}
        </svg>
      </div>
    </div>
  );
}
