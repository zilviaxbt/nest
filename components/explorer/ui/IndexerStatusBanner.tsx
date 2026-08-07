import { cn } from "@/lib/utils";

export interface IndexerStatusBannerProps {
  indexedBlock: number | null;
  chainHead: number | null;
  lag: number | null;
  className?: string;
}

/**
 * Honest indexer freshness indicator. Never silently presents stale data as
 * live — if the indexer is behind, it says so explicitly. Telemetry chip
 * grammar (mono, tokens): synced = success, behind = the ember attention
 * voice (--heat), unavailable = muted. The egg-dot is static — nothing
 * pulses, ever.
 */
export function IndexerStatusBanner({ indexedBlock, chainHead, lag, className }: IndexerStatusBannerProps) {
  const unavailable = indexedBlock == null;
  const behind = lag != null && lag > 5;
  const tone = unavailable
    ? "border-border bg-card/60 text-muted-foreground"
    : behind
      ? "border-heat/30 bg-heat/[0.12] text-heat"
      : "border-success/30 bg-success/10 text-success";

  const text = unavailable
    ? "Indexer status unavailable"
    : behind
      ? `Indexer is ${lag?.toLocaleString()} block${lag === 1 ? "" : "s"} behind chain head`
      : "Indexer synced with chain head";

  return (
    <div className={cn("inline-flex h-6 items-center gap-2 whitespace-nowrap rounded border px-2 font-mono text-[11px]", tone, className)}>
      <span
        aria-hidden
        className={cn("h-1.5 w-1.5 rounded-full", unavailable ? "bg-muted-foreground" : behind ? "bg-heat" : "bg-success")}
      />
      {text}
      {indexedBlock != null && chainHead != null && (
        <span className="num text-muted-foreground">{indexedBlock.toLocaleString()} / {chainHead.toLocaleString()}</span>
      )}
    </div>
  );
}
