import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Explorer primitive system — Aurora Wave 4 (docs/AURORA.md → "Component
 * grammar", "Shape & elevation"). The explorer's ~18 importers all draw from
 * this file, so the grammar lands here once: solid card surfaces (INTEL is a
 * data-surface="solid" zone), 1px hairlines, 4px radii, .terminal-title
 * furniture, .num data voice, the sanctioned .skeleton, and sentence-case
 * grammar buttons. No component forks — restyling the primitives IS the
 * migration.
 */

/** Card wrapper for a titled section — L1 solid surface. */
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
    <section className={cn("rounded border border-border bg-card", className)}>
      {(title || action) && (
        <header className="flex min-h-9 items-center justify-between gap-3 border-b border-border px-3 py-1.5">
          {typeof title === "string" ? <h2 className="terminal-title">{title}</h2> : title}
          {action}
        </header>
      )}
      <div className={cn("p-3", bodyClassName)}>{children}</div>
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
  /** UI-state tier voices; "warning" rides --heat (attention, not error). */
  accent?: "primary" | "success" | "danger" | "warning";
  className?: string;
}) {
  const accentClass =
    accent === "primary" ? "text-primary"
    : accent === "success" ? "text-success"
    : accent === "danger" ? "text-destructive"
    : accent === "warning" ? "text-heat"
    : "text-foreground";
  return (
    <div className={cn("rounded border border-border bg-card p-3", className)}>
      <p className="terminal-title">{label}</p>
      <p className={cn("num mt-1.5 text-xl font-medium", accentClass)}>{value}</p>
      {hint != null && <p className="mt-0.5 text-[12px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * Bowl-only-in-absence (Component grammar → EMPTY STATES): the single-stroke
 * bowl at text-border, one display-voice line, muted explanation. The mark is
 * learned as "the shape you see before your nest is full".
 */
export function EmptyState({ title, description }: { title: string; description?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded border border-border/60 bg-card/60 px-6 py-12 text-center">
      <svg
        aria-hidden
        viewBox="0 0 48 48"
        className="h-12 w-12 text-border"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      >
        <path d="M7 19a17 17 0 0 0 34 0" />
        <path d="M7 19h34" />
      </svg>
      <p className="font-display text-[20px] font-medium leading-tight text-foreground">{title}</p>
      {description && (
        <p className="max-w-sm text-[12px] leading-relaxed text-muted-foreground">{description}</p>
      )}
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
    <div className="flex flex-col items-center justify-center gap-1 rounded border border-destructive/40 bg-destructive/5 px-6 py-10 text-center">
      <p className="text-[13px] font-medium text-destructive">{title}</p>
      <p className="max-w-sm text-[12px] text-muted-foreground">{description}</p>
    </div>
  );
}

/**
 * Geometry-only placeholder riding the sanctioned .skeleton class (two-step
 * opacity, no shimmer, static under reduced motion). Numbers never skeleton —
 * numeric slots render the em dash until real data lands.
 */
export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("skeleton rounded", className)} />;
}

const pagerButton =
  "inline-flex h-8 items-center rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
const pagerDisabled =
  "inline-flex h-8 items-center rounded border border-border/50 px-3 text-[12px] font-medium text-muted-foreground/50";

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
        <Link href={build(prevCursor)} className={pagerButton}>
          ← Newer
        </Link>
      ) : (
        <span className={pagerDisabled}>← Newer</span>
      )}
      {nextCursor != null ? (
        <Link href={build(nextCursor)} className={pagerButton}>
          Older →
        </Link>
      ) : (
        <span className={pagerDisabled}>Older →</span>
      )}
    </div>
  );
}

/** Definition list row for detail pages — .terminal-title label, 13px value. */
export function DetailRow({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-1 border-b border-border/50 py-3 last:border-0 sm:flex-row sm:items-center sm:gap-4", className)}>
      <dt className="terminal-title w-full shrink-0 sm:w-52">{label}</dt>
      <dd className="min-w-0 flex-1 text-[13px] text-foreground">{children}</dd>
    </div>
  );
}
