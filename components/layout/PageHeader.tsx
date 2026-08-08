import type { ReactNode } from "react";

type PageHeaderProps = {
  /**
   * Page title (20px Satoshi 600) — omit on full-bleed table pages per the
   * grammar.
   */
  title?: string;
  /** Page-scoped controls for the strip's right cluster (timeframe, data-age tick). */
  children?: ReactNode;
};

/**
 * Aurora page-header grammar (docs/AURORA.md → Navigation shell): a single
 * strip — page title left, page-scoped controls right. The zone breadcrumb
 * lives in the sticky app Header (crumbForPathname), so pages never repeat
 * it here; renders nothing when a page has neither title nor controls.
 * Server component; interactive controls arrive via `children`.
 */
export function PageHeader({ title, children }: PageHeaderProps) {
  if (!title && !children) return null;
  return (
    <header className="flex min-h-10 items-center gap-3">
      {title ? (
        <h1 className="text-xl font-semibold leading-tight text-foreground">
          {title}
        </h1>
      ) : null}
      {children ? (
        <div className="ml-auto flex items-center gap-3">{children}</div>
      ) : null}
    </header>
  );
}
