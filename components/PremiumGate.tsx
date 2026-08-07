"use client";

import Link from "next/link";
import { useWallet } from "@/lib/wallet/context";
import { isPremiumBypassEnabled } from "@/lib/premium";

interface PremiumGateProps {
  featureName: string;
  description: string;
}

const premiumSymbol =
  process.env.NEXT_PUBLIC_PREMIUM_TOKEN_SYMBOL || "NEST";

export function PremiumGate({ featureName, description }: PremiumGateProps) {
  const { isConnected, isPremium, premiumLoading } = useWallet();

  if (isPremiumBypassEnabled() || isPremium) return null;

  return (
    // L3 overlay (elevation spec): the one sanctioned backdrop + the one
    // sanctioned drop shadow; glow shadows removed (Wave 5 burn-down). Left
    // offset tracks the live sidebar width var, not a hardcoded rail.
    <div className="fixed inset-0 md:left-[var(--app-sidebar-width,3rem)] z-20 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div className="relative flex flex-col items-center gap-5 rounded border border-border bg-popover px-10 py-10 shadow-[0_24px_48px_-24px_rgba(0,0,0,0.6)] max-w-sm mx-4">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10 ring-1 ring-primary/30">
          <svg className="h-8 w-8 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            <circle cx="12" cy="16" r="1" fill="currentColor" />
          </svg>
        </div>

        <div className="text-center">
          <h2 className="text-lg font-extrabold text-foreground tracking-tight">Premium Feature</h2>
          <p className="mt-2 text-xs text-muted-foreground leading-relaxed max-w-[260px]">
            {description}
          </p>
        </div>

        {premiumLoading ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <svg className="h-4 w-4 motion-safe:animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
              <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
            </svg>
            Checking premium status&hellip;
          </div>
        ) : !isConnected ? (
          <Link
            href="/wallet"
            className="flex items-center gap-2.5 rounded-lg border border-amber-500/20 bg-amber-500/[0.05] px-4 py-2.5 hover:bg-amber-500/[0.1] transition-colors"
          >
            <svg className="h-4 w-4 shrink-0 text-amber-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="6" width="20" height="12" rx="2" />
              <path d="M22 10H18a2 2 0 0 0 0 4h4" />
              <circle cx="18" cy="12" r="0.5" fill="currentColor" />
            </svg>
            <span className="text-[11px] text-amber-300/80 leading-snug text-left">
              <span className="font-bold text-amber-300">Connect your wallet</span> to access premium features.
            </span>
          </Link>
        ) : (
          <div className="flex flex-col items-center gap-3 w-full">
            <p className="text-[11px] text-amber-300/80 leading-snug text-center">
              Premium access is configured via{" "}
              <span className="font-bold text-amber-300">${premiumSymbol}</span> transfers.
              Set <code className="text-[10px]">PREMIUM_*</code> env vars to enable checks.
            </p>
            <Link
              href="/wallet"
              className="text-[10px] text-muted-foreground/60 hover:text-muted-foreground transition-colors underline underline-offset-2"
            >
              Go to Nestfolio
            </Link>
          </div>
        )}

        <p className="text-[10px] text-muted-foreground/40 tracking-wide uppercase">
          {featureName}
        </p>
      </div>
    </div>
  );
}
