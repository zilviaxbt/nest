"use client";

import { useState } from "react";
import { ETHEREUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from "@/lib/swap/constants";
import { networkName } from "@/lib/swap/widget-logic";
import { cn } from "@/lib/utils";

function letterFallback(symbol: string): string {
  return (symbol || "?").slice(0, 3).toUpperCase();
}

/** Round token logo with a graceful gradient-letter fallback. */
export function TokenLogo({
  logoUrl,
  symbol,
  size = 32,
  className,
}: {
  logoUrl?: string | null;
  symbol: string;
  size?: number;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  const showImg = logoUrl && !broken;
  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-[10px] font-bold text-muted-foreground",
        className
      )}
      style={{ width: size, height: size }}
    >
      {showImg ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={logoUrl}
          alt={symbol}
          width={size}
          height={size}
          className="h-full w-full object-cover"
          onError={() => setBroken(true)}
        />
      ) : (
        <span aria-hidden>{letterFallback(symbol)}</span>
      )}
    </span>
  );
}

/**
 * Bare chain glyph (no positioning), sized to fill its container.
 *
 * The raw fills below are CHAIN BRAND MARKS (Ethereum blue, Robinhood green)
 * — market objects like token logos, not themeable chrome, so they stay
 * literal by design (aurora-lint raw-color allowlist documents the ruling).
 */
export function ChainIcon({ chainId, size = 16 }: { chainId: number; size?: number }) {
  const label = networkName(chainId);
  const glyph =
    chainId === ETHEREUM_CHAIN_ID ? (
      <svg viewBox="0 0 24 24" width={size} height={size} aria-label={label}>
        <circle cx="12" cy="12" r="12" fill="#4B63C7" />
        <path d="M12 4l4.5 8L12 14.6 7.5 12 12 4z" fill="#fff" opacity="0.95" />
        <path d="M12 15.6L7.5 13 12 20l4.5-7-4.5 2.6z" fill="#fff" opacity="0.7" />
      </svg>
    ) : chainId === ROBINHOOD_CHAIN_ID ? (
      <svg viewBox="0 0 24 24" width={size} height={size} aria-label={label}>
        <circle cx="12" cy="12" r="12" fill="#0F9D58" />
        <path
          d="M8.5 16.5V8.5h4a2.5 2.5 0 0 1 .6 4.93L15.5 16.5h-2.2l-2-3h-.6v3h-2.2zm2.2-4.8h1.6a.9.9 0 0 0 0-1.8h-1.6v1.8z"
          fill="#fff"
        />
      </svg>
    ) : (
      <svg viewBox="0 0 24 24" width={size} height={size} aria-label={label}>
        <circle cx="12" cy="12" r="12" fill="#6b7280" />
      </svg>
    );
  return glyph;
}

/** Small chain glyph shown as an overlaid badge on the token logo. */
export function ChainBadge({ chainId, size = 14 }: { chainId: number; size?: number }) {
  return (
    <span
      title={networkName(chainId)}
      className="pointer-events-none absolute -bottom-0.5 -right-0.5 inline-flex overflow-hidden rounded-full ring-2 ring-card"
      style={{ width: size, height: size }}
    >
      <ChainIcon chainId={chainId} size={size} />
    </span>
  );
}

/** Token logo with a chain badge overlaid at the bottom-right. */
export function TokenLogoWithChainBadge({
  logoUrl,
  symbol,
  chainId,
  size = 32,
}: {
  logoUrl?: string | null;
  symbol: string;
  chainId: number;
  size?: number;
}) {
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      <TokenLogo logoUrl={logoUrl} symbol={symbol} size={size} />
      <ChainBadge chainId={chainId} size={Math.max(12, Math.round(size * 0.44))} />
    </span>
  );
}
