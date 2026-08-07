"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Sidebar } from "@/components/layout/Sidebar";
import { Header } from "@/components/layout/Header";
import { TrendingBanner } from "@/components/layout/TrendingBanner";

/**
 * Product chrome (sidebar, header, trending banner) for all dApp routes.
 * The marketing landing at `/` renders children full-bleed with no shell.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isMarketing = pathname === "/";

  if (isMarketing) {
    return <>{children}</>;
  }

  return (
    <>
      <div aria-hidden className="app-backdrop" />
      <Sidebar />
      <div className="ml-0 md:ml-[var(--app-sidebar-width,3.5rem)] flex min-h-screen flex-col transition-[margin] duration-200 ease-in-out">
        <Header />
        <TrendingBanner />
        <main className="flex-1 px-4 py-3">{children}</main>
      </div>
    </>
  );
}
