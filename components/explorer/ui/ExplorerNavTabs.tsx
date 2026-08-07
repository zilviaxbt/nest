"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

/**
 * Explorer shell nav — the page-level tab grammar (docs/AURORA.md →
 * "Component grammar" TABS) as links: h-9 13px, active = text-foreground +
 * the 2px primary bottom bar; navigation snaps, nothing slides. Detail
 * routes light their parent listing tab (block → Blocks, tx → Transactions)
 * so the shell always says where you are.
 */

const TABS: { href: string; label: string; alsoActive: string[] }[] = [
  { href: "/explorer", label: "Overview", alsoActive: [] },
  { href: "/explorer/blocks", label: "Blocks", alsoActive: ["/explorer/block"] },
  { href: "/explorer/transactions", label: "Transactions", alsoActive: ["/explorer/tx"] },
];

function isActive(pathname: string, tab: (typeof TABS)[number]): boolean {
  if (tab.href === "/explorer") return pathname === "/explorer";
  return [tab.href, ...tab.alsoActive].some(
    (base) => pathname === base || pathname.startsWith(`${base}/`),
  );
}

export function ExplorerNavTabs() {
  const pathname = usePathname() ?? "";
  return (
    <nav aria-label="Explorer sections" className="flex items-center gap-1">
      {TABS.map((t) => {
        const active = isActive(pathname, t);
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative inline-flex h-9 items-center px-3 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
            {active && <span aria-hidden className="absolute inset-x-0 -bottom-px h-0.5 bg-primary" />}
          </Link>
        );
      })}
    </nav>
  );
}
