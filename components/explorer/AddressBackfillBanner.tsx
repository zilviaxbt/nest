"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";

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

/**
 * When an address has on-chain activity outside the live indexing window, this
 * banner auto-enqueues a targeted backfill and refreshes the page when done.
 */
export function AddressBackfillBanner({ address, needsBackfill, initial }: Props) {
  const router = useRouter();
  const [status, setStatus] = useState<AddressBackfillStatus | null>(initial ?? null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!needsBackfill) return;

    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    const poll = async () => {
      try {
        const res = await fetch(`/api/explorer/addresses/${encodeURIComponent(address)}/backfill`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as { backfill: AddressBackfillStatus };
        if (cancelled) return;
        setStatus(data.backfill);
        if (data.backfill.status === "complete" && data.backfill.blocksDone > 0) {
          setMessage("Historical activity indexed — refreshing…");
          router.refresh();
        } else if (data.backfill.status === "failed") {
          setMessage(data.backfill.error ?? "Backfill failed");
        } else if (data.backfill.status === "running") {
          setMessage(
            `Indexing historical blocks… ${data.backfill.blocksDone}/${data.backfill.blocksTotal}`,
          );
        } else if (data.backfill.status === "pending") {
          setMessage("Queued for historical indexing…");
        }
      } catch {
        /* ignore transient errors while polling */
      }
    };

    const start = async () => {
      try {
        const res = await fetch(`/api/explorer/addresses/${encodeURIComponent(address)}/backfill`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        if (res.ok) {
          const data = (await res.json()) as { backfill: AddressBackfillStatus; skipped?: boolean };
          if (!cancelled) {
            setStatus(data.backfill);
            if (data.skipped) return;
            if (data.backfill.status === "pending") setMessage("Queued for historical indexing…");
          }
        }
      } catch {
        if (!cancelled) setMessage("Could not start historical indexing");
      }
      void poll();
      pollTimer = setInterval(() => void poll(), 4000);
    };

    void start();

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [address, needsBackfill, router]);

  if (!needsBackfill) return null;
  if (status?.status === "complete" && status.blocksDone === 0 && !status.error) {
    return (
      <div className="rounded-xl border border-border/60 bg-muted/20 px-4 py-3 text-sm text-muted-foreground">
        No indexed history found for this address. It may have no on-chain activity, or the external
        index could not locate transactions.
      </div>
    );
  }
  if (status?.status === "unavailable") {
    return (
      <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm text-amber-200/90">
        Historical indexing is unavailable — set <code className="text-xs">EXPLORER_API_URL</code> on
        the backend.
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm text-foreground">
      {(status?.status === "pending" || status?.status === "running") && (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
      )}
      <div>
        <p className="font-medium text-primary">Indexing historical activity</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {message ??
            "This address has on-chain history from before the live indexer window. Fetching it now…"}
        </p>
      </div>
    </div>
  );
}
