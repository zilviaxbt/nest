import { swapLogger } from "../observability/logger";

/**
 * Lightweight metrics hooks for swap observability. In-process counters now;
 * these method calls are the integration points for a real metrics backend
 * (StatsD/Prometheus/OTel) without changing call sites.
 */
export type SwapMetric =
  | "quote.success"
  | "quote.no_route"
  | "quote.error"
  | "execution.built"
  | "execution.rejected"
  | "wallet.rejected"
  | "same_chain.completed"
  | "cross_chain.completed"
  | "provider.error"
  | "plan.advanced";

export class SwapAnalyticsService {
  private counters = new Map<SwapMetric, number>();
  private latencies: Record<string, number[]> = {};

  increment(metric: SwapMetric, by = 1): void {
    this.counters.set(metric, (this.counters.get(metric) ?? 0) + by);
  }

  recordLatency(name: string, ms: number): void {
    (this.latencies[name] ??= []).push(ms);
  }

  /** Record quoted vs reconciled fee revenue for later analysis. */
  recordFee(kind: "quoted" | "reconciled", amount: string | undefined, token?: string): void {
    if (!amount) return;
    swapLogger.info("fee.recorded", { feeKind: kind, feeAmount: amount, feeToken: token });
  }

  snapshot(): Record<string, unknown> {
    const counters = Object.fromEntries(this.counters);
    const latency: Record<string, number> = {};
    for (const [name, samples] of Object.entries(this.latencies)) {
      if (samples.length) {
        latency[name] = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
      }
    }
    return { counters, latency };
  }
}
