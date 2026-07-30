/**
 * Shared capacity-sizing thresholds and helpers.
 *
 * Kept separate from {@link MetricsService} so both the live capacity hints and
 * the peak/spike tracker derive a vCPU recommendation the exact same way — a
 * spike's "recommended vCPU" must match what the dashboard would have shown at
 * that instant.
 */

/** Above this process CPU% we treat load as elevated and scale toward 4 vCPU. */
export const VCPU_ELEVATED_THRESHOLD = 70;
/** Above this process CPU% a single core is no longer comfortable (→ 2 vCPU). */
export const VCPU_MODERATE_THRESHOLD = 35;
/** Hard cap on the recommendation for this single-chain workload. */
export const VCPU_MAX = 4;

/**
 * Recommend a vCPU count from current process CPU% and the host core count.
 *
 * - ≤ 35%  → 1 vCPU (light, steady state)
 * - 35–70% → 2 vCPU
 * - > 70%  → min(cpuCount, 4) — the "jump toward 4" the fans announce.
 */
export function suggestVcpu(cpuPercent: number, cpuCount: number): number {
  if (cpuPercent > VCPU_ELEVATED_THRESHOLD) return Math.min(cpuCount, VCPU_MAX);
  if (cpuPercent > VCPU_MODERATE_THRESHOLD) return 2;
  return 1;
}
