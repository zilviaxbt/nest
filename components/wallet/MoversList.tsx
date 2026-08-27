"use client";

import Link from "next/link";
import { formatUsdCompactMicro } from "@/lib/format";
import { formatDelta } from "@/lib/market-format";
import { tokenAccentTriple, tokenAvatarLetter } from "@/lib/format";
import type { CSSProperties } from "react";
import type { DashboardPosition } from "@/lib/portfolio/dashboard";

function Avatar({ symbol, image }: { symbol: string; image: string | null }) {
  if (image) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={image} alt={symbol} width={24} height={24} className="rounded-full shrink-0" />;
  }
  return (
    <span
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[9px] font-bold"
      style={
        {
          "--token-accent": tokenAccentTriple(symbol),
          backgroundColor: "hsl(var(--token-accent) / 0.18)",
          color: "hsl(var(--token-accent))",
        } as CSSProperties
      }
    >
      {tokenAvatarLetter(symbol)}
    </span>
  );
}

/**
 * Highest 24h movers among HELD assets — ranked by |change| × value
 * (lib/portfolio/dashboard.pickMovers), so this is "what moved my nest",
 * not "what moved the market".
 */
export function MoversList({ movers }: { movers: DashboardPosition[] }) {
  if (movers.length === 0) {
    return (
      <p className="text-[11px] text-muted-foreground/50 py-4">
        No 24h moves among priced holdings yet.
      </p>
    );
  }
  return (
    <div className="divide-y divide-border/40">
      {movers.map((m) => {
        const href = /^0x[a-f0-9]{40}$/.test(m.token) ? `/token/${m.token}` : null;
        const delta = m.change24h != null ? m.change24h * 100 : null;
        const dayUsd =
          m.valueUsd != null && m.change24h != null && m.change24h > -1
            ? m.valueUsd - m.valueUsd / (1 + m.change24h)
            : null;
        const inner = (
          <>
            <Avatar symbol={m.symbol} image={m.image} />
            <div className="min-w-0 flex-1">
              <span className="text-[11px] font-semibold text-foreground truncate block">{m.symbol}</span>
              <span className="num text-[9px] text-muted-foreground/50">
                {m.valueUsd != null ? formatUsdCompactMicro(m.valueUsd) : ""} held
              </span>
            </div>
            <div className="text-right shrink-0">
              <div
                className={`num text-[11px] font-semibold ${
                  (m.change24h ?? 0) >= 0 ? "text-positive" : "text-negative"
                }`}
              >
                {formatDelta(delta)}
              </div>
              {dayUsd != null ? (
                <div className={`num text-[9px] ${dayUsd >= 0 ? "text-positive/70" : "text-negative/70"}`}>
                  {dayUsd > 0 ? "+" : dayUsd < 0 ? "−" : ""}
                  {formatUsdCompactMicro(Math.abs(dayUsd))}
                </div>
              ) : null}
            </div>
          </>
        );
        const cls =
          "flex items-center gap-2.5 px-1 py-2 transition-colors duration-150 hover:bg-primary/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 rounded";
        return href ? (
          <Link key={m.token} href={href} className={cls}>
            {inner}
          </Link>
        ) : (
          <div key={m.token} className={cls}>
            {inner}
          </div>
        );
      })}
    </div>
  );
}
