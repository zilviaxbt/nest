/**
 * Launch → FanPair mapper — the single home for feeding launch DTOs into the
 * HotPairsFan organism (trending's Graduating/Fresh fans, launchpads'
 * Hottest/Newest fans). DOM-free like launch-helpers; the stat variant names
 * the honest sort/measure the surface is showing.
 */

import type { FanPair } from "@/components/home/HotPairsFan";
import type { Launch } from "@/lib/types";
import type { TokenImgInfo } from "@/lib/token-image-cache";
import { EM_DASH, formatTimeAgo, formatUsdCompact } from "@/lib/format";
import {
  graduationProgress,
  launchAssetId,
  launchCreatedMs,
  launchDisplayName,
  launchHref,
  launchImageUrl,
  launchLiquidityUsd,
  launchMcapUsd,
  launchPoolAddress,
  launchPriceUsd,
  launchVolume24hUsd,
  statusLabel,
  statusTone,
} from "./launch-helpers";

/** Which foot-stat the card wears — matches the surface's sort story.
 * "volume" uses the fan's default Vol 24h foot. */
export type LaunchFanStat = "graduation" | "age" | "volume" | "liquidity";

export function launchToFanPair(
  l: Launch,
  i: number,
  images: Record<string, TokenImgInfo>,
  stat: LaunchFanStat,
  opts?: {
    /** Launchpad provenance chip (padChipForLaunch's shape). */
    pad?: { name: string; dead?: boolean } | null;
    /** Show the Live/Graduated status pill — for fans that mix statuses. */
    withStatus?: boolean;
  },
): FanPair {
  const id = launchAssetId(l);
  const prog = graduationProgress(l);
  const createdMs = launchCreatedMs(l);
  const base: FanPair = {
    key: `${id ?? "launch"}-${i}`,
    href: launchHref(l),
    symbol: launchDisplayName(l).replace(/^\$/, ""),
    quote: "",
    image: launchImageUrl(l) ?? (id ? (images[id]?.image ?? null) : null),
    volume24h: launchVolume24hUsd(l) ?? 0,
    change24h: null,
    priceUsd: launchPriceUsd(l) ?? (id ? (images[id]?.price_usd ?? null) : null),
    marketCap: launchMcapUsd(l),
    liquidity: launchLiquidityUsd(l),
    assetId: id,
    sparkPoolId: launchPoolAddress(l),
  };
  if (opts?.pad) {
    base.chip = { text: opts.pad.name, dead: opts.pad.dead };
  }
  if (opts?.withStatus) {
    base.badge = {
      text: statusLabel(l.sale_status),
      tone: statusTone(l.sale_status),
    };
  }
  if (stat === "graduation") {
    base.stat = {
      label: "Graduated",
      text: prog != null ? `${Math.round(prog)}%` : EM_DASH,
    };
  } else if (stat === "age") {
    base.stat = {
      label: "Launched",
      text:
        createdMs > 0
          ? formatTimeAgo(createdMs, { minUnit: "m", maxUnit: "mo", nowLabel: "now" })
          : EM_DASH,
    };
  } else if (stat === "liquidity") {
    base.stat = {
      label: "Liquidity",
      text: formatUsdCompact(launchLiquidityUsd(l)),
    };
  }
  return base;
}
