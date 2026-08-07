import { cn } from "@/lib/utils";

export interface IndexerStatusBannerProps {
  indexedBlock: number | null;
  chainHead: number | null;
  lag: number | null;
  className?: string;
}

/**
 * Honest indexer freshness indicator. Never silently presents stale data as
 * live — if the indexer is behind, it says so explicitly.
 */
export function IndexerStatusBanner({ indexedBlock, chainHead, lag, className }: IndexerStatusBannerProps) {
  const unavailable = indexedBlock == null;
  const behind = lag != null && lag > 5;
  const tone = unavailable
    ? "bg-muted text-muted-foreground ring-border"
    : behind
      ? "bg-yellow-500/10 text-yellow-400 ring-yellow-500/30"
      : "bg-success/10 text-success ring-success/30";

  const text = unavailable
    ? "Indexer status unavailable"
    : behind
      ? `Indexer is ${lag?.toLocaleString()} block${lag === 1 ? "" : "s"} behind chain head`
      : "Indexer synced with chain head";

  return (
    <div className={cn("inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ring-1", tone, className)}>
      <span className={cn("h-1.5 w-1.5 rounded-full", unavailable ? "bg-muted-foreground" : behind ? "bg-yellow-400 motion-safe:animate-pulse" : "bg-success")} />
      {text}
      {indexedBlock != null && chainHead != null && (
        <span className="text-muted-foreground">· {indexedBlock.toLocaleString()} / {chainHead.toLocaleString()}</span>
      )}
    </div>
  );
}
