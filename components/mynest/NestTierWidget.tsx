"use client";

import { useMemo } from "react";
import { BadgeCheck, Gift, Coins, Percent } from "lucide-react";
import { formatUsdLoose, formatUsdWhole } from "@/lib/format";
import { useWallet } from "@/lib/wallet/context";
import { useNestFeeTier } from "@/lib/swap/hooks/useNestFeeTier";
import { useSwapConfig } from "@/lib/swap/hooks/useSwapConfig";
import type { NestFeeTierPerk } from "@/lib/swap/types";
import { cn } from "@/lib/utils";

/** Tier ladder amounts: whole dollars from $1,000 up, cents below it. */
function formatUsd(value: number): string {
  return value >= 1000 ? formatUsdWhole(value) : formatUsdLoose(value);
}

function formatMultiplier(m: number | null): string {
  return m == null ? "TBD" : `${m}×`;
}

/**
 * "Nest Tier" widget for My Nest. Shows the connected wallet's current fee/reward
 * tier (from its $NEST holdings) and the full ladder of tiers with the fee and
 * airdrop/staking reward multipliers for each. Reward multipliers are shown as
 * "TBD" until the values are finalized.
 */
export function NestTierWidget() {
  const { address, isConnected } = useWallet();
  const { feeTier, tiers: loadedTiers } = useNestFeeTier(address);
  const { config } = useSwapConfig();

  // Prefer the last loaded ladder (the same for every wallet, so it survives a
  // wallet switch); fall back to the public ladder so the tiers still render
  // before anything has loaded.
  const tiers: NestFeeTierPerk[] = useMemo(() => {
    if (loadedTiers?.length) return loadedTiers;
    return config?.feeTiers ?? [];
  }, [loadedTiers, config]);

  const currentTier = isConnected ? feeTier?.tier ?? null : null;
  const holdingUsd = feeTier?.holdingUsd ?? null;
  const next = feeTier?.nextTier ?? null;

  // Progress toward the next tier (0-100), only when holdings are known.
  const progressPct = useMemo(() => {
    if (holdingUsd == null || !next) return null;
    const current = tiers.find((t) => t.tier === currentTier);
    const floor = current?.minUsd ?? 0;
    const span = next.minUsd - floor;
    if (span <= 0) return 100;
    return Math.max(0, Math.min(100, ((holdingUsd - floor) / span) * 100));
  }, [holdingUsd, next, tiers, currentTier]);

  if (tiers.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-2 text-center">
        <p className="text-[12px] text-muted-foreground">Fee tiers are unavailable right now.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {/* Current status */}
      <div className="rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
        {!isConnected ? (
          <p className="text-[11px] leading-snug text-muted-foreground">
            Connect a wallet to see your tier — hold more $NEST for lower fees.
          </p>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <BadgeCheck className="h-3.5 w-3.5 shrink-0 text-primary" />
              <span className="truncate text-[12px] font-semibold text-foreground">
                {feeTier?.name ?? "Tier 1"}
              </span>
              <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[9px] font-semibold text-primary">
                {feeTier?.percent ?? "0.30"}%
              </span>
            </div>
            {holdingUsd != null ? (
              <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                {formatUsd(holdingUsd)}
              </span>
            ) : null}
          </div>
        )}

        {isConnected && next && progressPct != null ? (
          <div className="mt-1.5">
            <div className="mb-0.5 flex items-center justify-between text-[9px] text-muted-foreground">
              <span>To {next.name}</span>
              <span className="tabular-nums">
                {holdingUsd != null ? `${formatUsd(Math.max(0, next.minUsd - holdingUsd))} to go` : ""}
              </span>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-foreground/10">
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>

      {/* Ladder */}
      <div className="overflow-hidden rounded-lg border border-border/60">
        <div className="grid grid-cols-[0.9fr_0.8fr_0.6fr_0.7fr_0.7fr] gap-1 border-b border-border/50 bg-muted/40 px-2.5 py-1 text-[8.5px] font-medium uppercase tracking-wider text-muted-foreground/80">
          <span>Tier</span>
          <span className="text-right">$NEST</span>
          <span className="text-right">Fee</span>
          <span className="text-right">Airdrop</span>
          <span className="text-right">Staking</span>
        </div>
        <ul>
          {tiers.map((t) => {
            const active = currentTier === t.tier;
            return (
              <li
                key={t.tier}
                className={cn(
                  "grid grid-cols-[0.9fr_0.8fr_0.6fr_0.7fr_0.7fr] items-center gap-1 px-2.5 py-1 text-[10.5px]",
                  active ? "bg-primary/10" : "odd:bg-foreground/[0.02]"
                )}
              >
                <span className="flex items-center gap-1 font-medium text-foreground">
                  {active ? <BadgeCheck className="h-3 w-3 text-primary" /> : null}
                  {t.name}
                </span>
                <span className="text-right tabular-nums text-muted-foreground">
                  {t.minUsd === 0 ? "< " + formatUsd(tiers[1]?.minUsd ?? 100) : formatUsd(t.minUsd) + "+"}
                </span>
                <span className="flex items-center justify-end gap-0.5 text-right font-semibold tabular-nums text-foreground">
                  <Percent className="h-2.5 w-2.5 text-muted-foreground/60" />
                  {t.percent}
                </span>
                <span className="flex items-center justify-end gap-0.5 text-right tabular-nums text-muted-foreground">
                  <Gift className="h-2.5 w-2.5 text-muted-foreground/50" />
                  {formatMultiplier(t.airdropMultiplier)}
                </span>
                <span className="flex items-center justify-end gap-0.5 text-right tabular-nums text-muted-foreground">
                  <Coins className="h-2.5 w-2.5 text-muted-foreground/50" />
                  {formatMultiplier(t.stakingMultiplier)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
