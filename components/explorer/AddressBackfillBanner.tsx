"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { usePoll } from "@/lib/hooks/usePoll";

export interface AddressBackfillStatus {
  status: "idle" | "pending" | "running" | "complete" | "failed" | "unavailable";
  txsFound: number;
  blocksTotal: number;
  blocksDone: number;
  error?: string;
}

interface Props {
  address: string;
  /** True when the indexed DB has no activity for this address yet. */
  needsBackfill: boolean;
  initial?: AddressBackfillStatus;
}

/** States after which further polling can never change the answer. */
function isTerminal(status: AddressBackfillStatus["status"] | undefined): boolean {
  return status === "complete" || status === "failed" || status === "unavailable";
}

/**
 * When an address has on-chain activity outside the live indexing window, this
 * banner auto-enqueues a targeted backfill and refreshes the page when done.
 * Polling pauses in hidden tabs and stops for good on terminal states
 * (complete / failed / unavailable) instead of hammering the API forever.
 */
export function AddressBackfillBanner({ address, needsBackfill, initial }: Props) {
  const router = useRouter();
  const [status, setStatus] = useState<AddressBackfillStatus | null>(initial ?? null);
  const [message, setMessage] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  // router.refresh() must fire exactly once — repeating it on every poll while
  // "complete" put the page in a refresh loop before.
  const refreshedRef = useRef(false);

  const applyStatus = useCallback(
    (b: AddressBackfillStatus) => {
      setStatus(b);
      if (b.status === "complete" && b.blocksDone > 0) {
        if (!refreshedRef.current) {
          refreshedRef.current = true;
          setMessage("Historical activity indexed — refreshing…");
          router.refresh();
        }
      } else if (b.status === "failed") {
        setMessage(b.error ?? "Backfill failed");
      } else if (b.status === "running") {
        setMessage(`Indexing historical blocks… ${b.blocksDone}/${b.blocksTotal}`);
      } else if (b.status === "pending") {
        setMessage("Queued for historical indexing…");
      }
    },
    [router],
  );

  // Enqueue the targeted backfill once per address, then let polling take over.
  useEffect(() => {
    if (!needsBackfill) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/explorer/addresses/${encodeURIComponent(address)}/backfill`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        if (res.ok) {
          const data = (await res.json()) as { backfill: AddressBackfillStatus; skipped?: boolean };
          if (!cancelled) applyStatus(data.backfill);
        }
      } catch {
        if (!cancelled) setMessage("Could not start historical indexing");
      } finally {
        if (!cancelled) setStarted(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [address, needsBackfill, applyStatus]);

  usePoll(
    async () => {
      try {
        const res = await fetch(`/api/explorer/addresses/${encodeURIComponent(address)}/backfill`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as { backfill: AddressBackfillStatus };
        applyStatus(data.backfill);
      } catch {
        /* ignore transient errors while polling */
      }
    },
    {
      intervalMs: 4000,
      immediate: true,
      enabled: needsBackfill && started && !isTerminal(status?.status),
    },
  );

  if (!needsBackfill) return null;
  if (status?.status === "complete" && status.blocksDone === 0 && !status.error) {
    return (
      <div className="rounded border border-border/60 bg-muted/20 px-4 py-3 text-[13px] text-muted-foreground">
        No indexed history found for this address. It may have no on-chain activity, or the external
        index could not locate transactions.
      </div>
    );
  }
  if (status?.status === "unavailable") {
    // Attention, not error — the ember voice (--heat), never a raw amber.
    return (
      <div className="rounded border border-heat/30 bg-heat/[0.06] px-4 py-3 text-[13px]">
        <span className="font-medium text-heat">Historical indexing is unavailable</span>
        <span className="text-muted-foreground">
          {" "}— set <code className="font-mono text-xs">EXPLORER_API_URL</code> on the backend.
        </span>
      </div>
    );
  }
  if (status?.status === "failed") {
    return (
      <div className="rounded border border-destructive/30 bg-destructive/5 px-4 py-3 text-[13px]">
        <p className="font-medium text-destructive">Historical indexing failed</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {message ?? status.error ?? "The backfill could not be completed. Reload the page to retry."}
        </p>
      </div>
    );
  }

  // The success frame is the last thing users see of this banner — the heading
  // must not still say "Indexing…" while the message says "indexed".
  const done = status?.status === "complete";
  return (
    <div
      className={`flex items-center gap-3 rounded border px-4 py-3 text-[13px] text-foreground ${
        done ? "border-success/30 bg-success/5" : "border-primary/30 bg-primary/5"
      }`}
    >
      {(status?.status === "pending" || status?.status === "running") && (
        <Loader2 className="h-4 w-4 shrink-0 motion-safe:animate-spin text-primary" />
      )}
      <div>
        <p className={`font-medium ${done ? "text-success" : "text-primary"}`}>
          {done ? "Historical activity indexed" : "Indexing historical activity"}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {message ??
            "This address has on-chain history from before the live indexer window. Fetching it now…"}
        </p>
      </div>
    </div>
  );
}
