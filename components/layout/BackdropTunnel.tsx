/**
 * The Vanishing Point backdrop (owner ruling 2026-08-26, picked from five
 * candidates): every ray aims at one center point and nested frames march
 * toward it in geometric steps — by the last they are sub-pixel, dissolving
 * into a radial mask that melts the structure away right at the tip, so the
 * tunnel reads as infinite rather than ending at a wall.
 *
 * Static server-rendered SVG: the geometry is computed once at module load,
 * there is no runtime work and nothing animates. Every stroke is
 * `--foreground` at low alpha, so each theme (dark OR light — the polarity
 * flips with the token) paints its own tunnel; the mask's black/white are
 * luminance values, not colors. vector-effect keeps the hairlines 1px at
 * every viewport, matching the chrome's 1px-hairline identity.
 */

const W = 1600;
const H = 900;
const CX = W / 2;
const CY = H / 2;
/** Perimeter spacing between rays (viewBox units). */
const STEP = 100;
/** Ray ink — tuned against the old flat grid's weight, a touch above it. */
const RAY_ALPHA = 0.07;
/** Frames: geometric zoom per step; ink decays a hair slower than size. */
const FRAME_COUNT = 16;
const FRAME_SHRINK = 0.78;
const FRAME_ALPHA = 0.078;
const FRAME_DECAY = 0.92;

const RAYS: ReadonlyArray<readonly [number, number]> = (() => {
  const pts: Array<readonly [number, number]> = [];
  for (let x = 0; x <= W; x += STEP) pts.push([x, 0], [x, H]);
  for (let y = STEP; y < H; y += STEP) pts.push([0, y], [W, y]);
  return pts;
})();

const FRAMES: ReadonlyArray<{ k: number; alpha: number }> = Array.from(
  { length: FRAME_COUNT },
  (_, i) => ({
    k: Math.pow(FRAME_SHRINK, i),
    alpha: FRAME_ALPHA * Math.pow(FRAME_DECAY, i),
  }),
);

export function BackdropTunnel() {
  return (
    <svg
      aria-hidden
      className="absolute inset-0 h-full w-full"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="xMidYMid slice"
    >
      <defs>
        {/* Hidden at the exact tip, easing to full strength by ~28% out —
            the long slow fade the eye reads as infinity. */}
        <radialGradient id="backdrop-tip-fade" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="black" />
          {/* ≈20% luminance — white at low opacity keeps the gate's no-hex
              rule honest for what is a mask value, not a color. */}
          <stop offset="0.08" stopColor="white" stopOpacity={0.2} />
          <stop offset="0.28" stopColor="white" />
          <stop offset="1" stopColor="white" />
        </radialGradient>
        <mask id="backdrop-tip-mask">
          <rect width={W} height={H} fill="url(#backdrop-tip-fade)" />
        </mask>
      </defs>
      <g mask="url(#backdrop-tip-mask)">
        {RAYS.map(([x, y]) => (
          <line
            key={`r${x}-${y}`}
            x1={x}
            y1={y}
            x2={CX}
            y2={CY}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
            style={{ stroke: `hsl(var(--foreground) / ${RAY_ALPHA})` }}
          />
        ))}
        {FRAMES.map(({ k, alpha }, i) => (
          <rect
            key={`f${i}`}
            x={CX - (W * k) / 2}
            y={CY - (H * k) / 2}
            width={W * k}
            height={H * k}
            fill="none"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
            style={{ stroke: `hsl(var(--foreground) / ${alpha.toFixed(4)})` }}
          />
        ))}
      </g>
    </svg>
  );
}
