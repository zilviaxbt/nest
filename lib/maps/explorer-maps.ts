/**
 * Nest-backed helpers for wallet/portfolio paths.
 *
 * Historically these hit Blockscout v2. They now read from our own Nest backend
 * (`NEST_API_URL`) — explorer tables for balances/transfers, screener `/stats`
 * for native USD. Export shapes are unchanged so WalletService / TokensService
 * keep working without further churn.
 */
import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";

export interface ExplorerHolder {
  address: string;
  balance: number;
  share: number | null;
  isContract: boolean;
}

export interface ExplorerTokenTransfer {
  hash: string;
  from: string;
  to: string;
  tokenAddress: string;
  tokenSymbol: string | null;
  tokenName: string | null;
  value: string;
  decimals: number;
  quantity: number;
  timestamp: number;
  priceUsd: number | null;
}

export interface ExplorerAddressToken {
  tokenAddress: string;
  symbol: string;
  name: string;
  balance: string;
  balanceRaw: string;
  decimals: number;
  priceUsd: number | null;
  image: string | null;
}

function nestApiBase(): string | null {
  const raw = env.NEST_API_URL?.replace(/\/$/, "");
  return raw || null;
}

async function nestJson<T>(path: string): Promise<T | null> {
  const base = nestApiBase();
  if (!base) return null;
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { Accept: "application/json", ...nestApiHeaders() },
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
    if (!res.ok) {
      console.warn(`[maps/nest] ${path} → ${res.status}`);
      return null;
    }
    return (await res.json()) as T;
  } catch (e) {
    console.warn(`[maps/nest] ${path} failed:`, e);
    return null;
  }
}

function rawToQuantity(raw: string, decimals: number): number {
  try {
    const bi = BigInt(raw || "0");
    const base = 10n ** BigInt(Math.max(0, Math.min(decimals, 36)));
    const whole = bi / base;
    const frac = bi % base;
    return Number(whole) + Number(frac) / Number(base);
  } catch {
    const n = Number(raw) / 10 ** decimals;
    return Number.isFinite(n) ? n : 0;
  }
}

function parsePrice(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Native USD from Nest screener `GET /stats` → `nativeUsd`. */
export async function fetchExplorerCoinPrice(): Promise<number | null> {
  const data = await nestJson<{ nativeUsd?: number | null }>("/stats");
  return parsePrice(data?.nativeUsd);
}

/** ERC-20 transfers for an address via Nest explorer (cursor-paginated). */
export async function fetchExplorerTokenTransfers(
  address: string,
  limit = 100,
): Promise<ExplorerTokenTransfer[]> {
  const out: ExplorerTokenTransfer[] = [];
  let cursor: string | null | undefined = undefined;
  const maxPages = Math.max(1, Math.ceil(limit / 50));

  for (let page = 0; page < maxPages && out.length < limit; page++) {
    const qs = new URLSearchParams({ limit: String(Math.min(50, limit - out.length)) });
    if (cursor) qs.set("cursor", cursor);
    const data = await nestJson<{
      items?: Array<{
        txHash?: string;
        from?: string;
        to?: string;
        token?: string;
        amount?: string;
        decimals?: number;
        symbol?: string | null;
        name?: string | null;
        ts?: number;
      }>;
      /** Legacy bare block number of the page's last row. */
      cursor?: number | string | null;
      /** Composite `"<block>:<logIndex>"` of the page's last row; older backends omit it. */
      nextCursor?: string | null;
    }>(`/explorer/addresses/${encodeURIComponent(address)}/transfers?${qs}`);

    if (!data?.items?.length) break;

    for (const item of data.items) {
      const from = item.from ?? "";
      const to = item.to ?? "";
      const tokenAddress = item.token ?? "";
      if (!from || !to || !tokenAddress) continue;
      const decimals = item.decimals != null && Number.isFinite(item.decimals) ? item.decimals : 18;
      const raw = item.amount ?? "0";
      // Explorer stores ts in unix seconds; WalletService expects ms.
      const tsSec = item.ts ?? 0;
      const tsMs = tsSec > 1e12 ? tsSec : tsSec * 1000;

      out.push({
        hash: item.txHash ?? "",
        from,
        to,
        tokenAddress,
        tokenSymbol: item.symbol ?? null,
        tokenName: item.name ?? null,
        value: raw,
        decimals,
        quantity: rawToQuantity(raw, decimals),
        timestamp: tsMs || Date.now(),
        // Nest transfers don't embed spot price; PnL uses Nest swaps / OHLCV.
        priceUsd: null,
      });
      if (out.length >= limit) break;
    }

    // Follow the composite cursor: the legacy bare block cursor starts the next
    // page below the whole block, so a page boundary inside a block (a swap's
    // two legs share one) silently drops the rest of it.
    cursor = data.nextCursor ?? (data.cursor != null ? String(data.cursor) : null);
    if (!cursor) break;
  }

  return out.slice(0, limit);
}

/** Current ERC-20 balances for an address via Nest explorer `token_balances`. */
export async function fetchExplorerAddressTokens(
  address: string,
  limit = 200,
): Promise<ExplorerAddressToken[]> {
  const data = await nestJson<{
    tokens?: Array<{
      tokenAddress?: string;
      symbol?: string;
      name?: string;
      balance?: string;
      decimals?: number;
      priceUsd?: number | null;
      image?: string | null;
    }>;
  }>(
    `/explorer/addresses/${encodeURIComponent(address)}/tokens?limit=${Math.max(1, Math.min(limit, 500))}`,
  );

  const out: ExplorerAddressToken[] = [];
  for (const item of data?.tokens ?? []) {
    const tokenAddress = item.tokenAddress ?? "";
    if (!tokenAddress) continue;
    const decimals = item.decimals != null && Number.isFinite(item.decimals) ? item.decimals : 18;
    const raw = item.balance ?? "0";
    const balanceNum = rawToQuantity(raw, decimals);
    if (!(balanceNum > 0)) continue;

    out.push({
      tokenAddress,
      symbol: item.symbol ?? "???",
      name: item.name ?? item.symbol ?? "Unknown",
      balance: String(balanceNum),
      balanceRaw: raw,
      decimals,
      priceUsd: parsePrice(item.priceUsd),
      image: item.image ?? null,
    });
    if (out.length >= limit) break;
  }

  return out;
}
