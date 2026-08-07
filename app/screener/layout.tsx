import type { ReactNode } from "react";

/**
 * /screener is a MARKETS surface — dense data sits on SOLID ground
 * (docs/AURORA.md → Shape & elevation, DECISION D1). The `data-surface`
 * attribute resolves every translucent panel step inside the route to
 * opaque `bg-card` via the globals.css rules; wrapping at the layout level
 * covers the loading.tsx fallback too.
 */
export default function ScreenerLayout({ children }: { children: ReactNode }) {
  return <div data-surface="solid">{children}</div>;
}
