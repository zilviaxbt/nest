/**
 * Interval multiplier for the per-tile pair pollers on the multi-chart desk.
 *
 * Each tile runs its own set of live pollers, so request volume grows linearly
 * with the grid. Up to 9 tiles the normal cadence is fine; past that the
 * intervals stretch proportionally (16 tiles ≈ 1.8× slower) so a full grid
 * doesn't multiply the request rate. Capped so a pathological count can't
 * effectively freeze the charts.
 */
export function multiChartPollScale(tileCount: number): number {
  if (!Number.isFinite(tileCount) || tileCount <= 9) return 1;
  return Math.min(3, tileCount / 9);
}
