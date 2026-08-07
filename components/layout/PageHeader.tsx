import type { ReactNode } from "react";

type PageHeaderProps = {
  /** Zone / route trail, e.g. ["Markets", "Screener"]. Rendered as one mono micro-label. */
  breadcrumb: string[];
  /**
   * Page title (20px Satoshi 600) below the strip — omit on full-bleed
   * table pages per the grammar.
   */
  title?: string;
  /** Page-scoped controls for the strip's right cluster (density toggle, timeframe, data-age tick). */
  children?: ReactNode;
};

/**
 * Aurora page-header grammar (docs/AURORA.md → Navigation shell):
 * every route opens with the same 40px strip — mono breadcrumb left,
 * page-scoped controls right — with the page title below it.
 * Server component; interactive controls arrive via `children`.
 */
export function PageHeader({ breadcrumb, title, children }: PageHeaderProps) {
  return (
    <header>
      <div className="flex h-10 items-center gap-3">
        <nav aria-label="Breadcrumb" className="terminal-title shrink-0">
          {breadcrumb.join(" / ")}
        </nav>
        {children ? (
          <div className="ml-auto flex items-center gap-3">{children}</div>
        ) : null}
      </div>
      {title ? (
        <h1 className="text-xl font-semibold leading-tight text-foreground">
          {title}
        </h1>
      ) : null}
    </header>
  );
}
