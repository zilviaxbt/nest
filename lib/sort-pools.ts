import type { Pool } from "@/lib/types";

export type PoolSortBy = "volume" | "volume7d" | "tvl" | "apr" | "reserves" | "recent";

function toNum(v: string | number | null | undefined): number {
  if (v == null) return 0;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isNaN(n) ? 0 : n;
}

function poolTvl(p: Pool): number {
  const tvl = toNum(p.tvl_usd);
  if (tvl > 0) return tvl;
  return toNum(p.token0_amount) + toNum(p.token1_amount);
}

function poolVolume24h(p: Pool): number {
  return toNum(p.volume_24h_usd);
}

function poolVolume7d(p: Pool): number {
  return toNum(p.volume_7d_usd);
}

function poolApr(p: Pool): number {
  return toNum(p.apr_24h);
}

function poolReserves(p: Pool): number {
  return toNum(p.token0_amount) + toNum(p.token1_amount);
}

function poolUpdated(p: Pool): number {
  const u = p.updated_at;
  if (!u) return 0;
  const t = typeof u === "string" ? new Date(u).getTime() : u instanceof Date ? u.getTime() : 0;
  return Number.isNaN(t) ? 0 : t;
}

/** Sort pools in place by the given key (descending: highest first). */
export function sortPools(pools: Pool[], by: PoolSortBy): Pool[] {
  const copy = [...pools];
  switch (by) {
    case "volume":
      copy.sort((a, b) => poolVolume24h(b) - poolVolume24h(a));
      break;
    case "volume7d":
      copy.sort((a, b) => poolVolume7d(b) - poolVolume7d(a));
      break;
    case "tvl":
      copy.sort((a, b) => poolTvl(b) - poolTvl(a));
      break;
    case "apr":
      copy.sort((a, b) => poolApr(b) - poolApr(a));
      break;
    case "reserves":
      copy.sort((a, b) => poolReserves(b) - poolReserves(a));
      break;
    case "recent":
      copy.sort((a, b) => poolUpdated(b) - poolUpdated(a));
      break;
    default:
      copy.sort((a, b) => poolTvl(b) - poolTvl(a));
  }
  return copy;
}
