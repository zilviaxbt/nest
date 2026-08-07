"use client";

/**
 * The Feather — the system's ONLY celebration (docs/AURORA.md → Motion table,
 * Aviary graft): one feather drops into the nest exactly once per swap
 * confirm, silent, non-interactive. The keyframes live in app/globals.css
 * behind the reduced-motion gate, and under reduce the whole drawing is
 * hidden (display: none on .animate-feather-drop / .animate-nest-receive) —
 * the completion state itself suffices.
 *
 * Colors are tokens only: the feather speaks --gold (the celebratory
 * register), the nest is drawn in chrome surface tones so it sits quietly on
 * every theme.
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
          className="animate-feather-drop absolute left-1/2 top-0 h-8 w-8 -translate-x-1/2 text-gold"
        >
          <path
            fill="currentColor"
            d="M20.24 3.76a5.5 5.5 0 0 0-7.78 0L5.1 11.12a4 4 0 0 0-1.05 3.86l-1.2 3.34a1 1 0 0 0 1.28 1.28l3.34-1.2a4 4 0 0 0 1.6-.4l1.2 1.2a.75.75 0 0 0 1.06-1.06l-1.05-1.05 2.02-2.02 1.34 1.34a.75.75 0 0 0 1.06-1.06l-1.34-1.34 4.58-4.58a5.5 5.5 0 0 0 0-7.78Z"
          />
          <path
            stroke="hsl(var(--background) / 0.6)"
            strokeWidth="0.9"
            strokeLinecap="round"
            fill="none"
            d="M18.5 5.5 6.5 17.5"
          />
        </svg>

        {/* Nest */}
        <svg
          viewBox="0 0 64 40"
          className="animate-nest-receive absolute bottom-0 left-1/2 h-10 w-16 -translate-x-1/2"
        >
          <ellipse cx="32" cy="30" rx="28" ry="9" fill="hsl(var(--muted))" />
          <path
            d="M6 28 Q32 6 58 28 Q52 38 32 38 Q12 38 6 28 Z"
            fill="hsl(var(--secondary))"
          />
          {[...Array(9)].map((_, i) => (
            <path
              key={i}
              d={`M${8 + i * 6} ${30 - (i % 3) * 3} q6 ${4 + (i % 2) * 4} 12 0`}
              stroke="hsl(var(--border))"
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
