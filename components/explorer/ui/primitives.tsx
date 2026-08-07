import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Card wrapper for a titled section. */
export function SectionCard({
  title,
  action,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn("rounded-xl border border-border bg-card/50", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          {typeof title === "string" ? <h2 className="text-sm font-semibold text-foreground">{title}</h2> : title}
          {action}
        </header>
      )}
      <div className={cn("p-4", bodyClassName)}>{children}</div>
    </section>
  );
}

/** Compact metric card for network overview / summaries. */
export function StatCard({
  label,
  value,
  hint,
  accent,
  className,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  accent?: "primary" | "success" | "danger" | "warning";
  className?: string;
}) {
  const accentClass =
    accent === "primary" ? "text-primary"
    : accent === "success" ? "text-success"
    : accent === "danger" ? "text-destructive"
    : accent === "warning" ? "text-yellow-400"
    : "text-foreground";
  return (
    <div className={cn("rounded-xl border border-border bg-card/50 p-4", className)}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={cn("mt-1 text-xl font-semibold tabular-nums", accentClass)}>{value}</p>
      {hint != null && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export function EmptyState({ title, description }: { title: string; description?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border bg-background/40 px-6 py-10 text-center">
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="max-w-sm text-xs text-muted-foreground">{description}</p>}
    </div>
  );
}

export function ErrorState({
  title = "Data unavailable",
  description = "The indexer did not return data for this request. It may be behind, restarting, or this record is not yet indexed.",
}: {
  title?: string;
  description?: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-destructive/30 bg-destructive/5 px-6 py-10 text-center">
      <p className="text-sm font-medium text-destructive">{title}</p>
      <p className="max-w-sm text-xs text-muted-foreground">{description}</p>
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("motion-safe:animate-pulse rounded bg-muted/50", className)} />;
}

/**
 * Cursor-based pagination controls (server-friendly links). Cursors may be
 * numbers (legacy block cursors) or opaque composite strings ("block:logIndex")
 * from the transfer listings' `nextCursor`.
 */
export function CursorPager({
  basePath,
  nextCursor,
  prevCursor,
  extraParams = {},
}: {
  basePath: string;
  nextCursor?: number | string | null;
  prevCursor?: number | string | null;
  extraParams?: Record<string, string | number | undefined>;
}) {
  const build = (cursor?: number | string | null) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(extraParams)) if (v != null && v !== "") sp.set(k, String(v));
    if (cursor != null) sp.set("cursor", String(cursor));
    const q = sp.toString();
    return q ? `${basePath}?${q}` : basePath;
  };
  return (
    <div className="flex items-center justify-end gap-2 pt-3">
      {prevCursor != null ? (
        <Link href={build(prevCursor)} className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-accent">
          ← Newer
        </Link>
      ) : (
        <span className="rounded-md border border-border/50 px-3 py-1.5 text-xs text-muted-foreground/50">← Newer</span>
      )}
      {nextCursor != null ? (
        <Link href={build(nextCursor)} className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-accent">
          Older →
        </Link>
      ) : (
        <span className="rounded-md border border-border/50 px-3 py-1.5 text-xs text-muted-foreground/50">Older →</span>
      )}
    </div>
  );
}

/** Definition list row for detail pages. */
export function DetailRow({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-1 border-b border-border/50 py-3 last:border-0 sm:flex-row sm:items-center sm:gap-4", className)}>
      <dt className="w-full shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:w-52">{label}</dt>
      <dd className="min-w-0 flex-1 text-sm text-foreground">{children}</dd>
    </div>
  );
}
