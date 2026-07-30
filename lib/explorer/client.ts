/**
 * Server-side fetchers for the Nest backend explorer API (`NEST_API_URL`).
 * Never import into a client component — `NEST_API_URL` is server-only.
 * All fetchers return `null` on failure so pages can render honest empty/error
 * states instead of crashing (no fabricated data).
 *
 * Server-only: `NEST_API_URL` is a server env var — never import this into a
 * client component.
 */
import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";
import type {
  AddressDetail,
  AddressTokensResponse,
  BlockDetailResponse,
  BlockSummary,
  ContractDetail,
  Counterparty,
  ExplorerGraphResponse,
  HealthResponse,
  HoldersResponse,
  OverviewResponse,
  Paginated,
  PoolDetail,
  SearchResponse,
  TokenDetail,
  TransferDto,
  TxDetailResponse,
  TxSummary,
} from "./types";

const BASE = `${env.NEST_API_URL}/explorer`;

async function get<T>(path: string, revalidate = 5): Promise<T | null> {
  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: nestApiHeaders(),
      signal: AbortSignal.timeout(15_000),
      next: { revalidate },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export const explorerClient = {
  health: () => get<HealthResponse>("/health", 5),
  overview: () => get<OverviewResponse>("/overview", 3),

  listBlocks: (limit = 25, cursor?: number) =>
    get<Paginated<BlockSummary>>(`/blocks${qs({ limit, cursor })}`, 3),
  getBlock: (id: string) => get<BlockDetailResponse>(`/blocks/${encodeURIComponent(id)}`, 10),

  listTransactions: (limit = 25, cursor?: number) =>
    get<Paginated<TxSummary>>(`/transactions${qs({ limit, cursor })}`, 3),
  getTransaction: (hash: string) => get<TxDetailResponse>(`/transactions/${encodeURIComponent(hash)}`, 30),

  getAddress: (address: string) => get<AddressDetail>(`/addresses/${encodeURIComponent(address)}`, 5),
  addressTransactions: (address: string, direction = "all", limit = 25, cursor?: number) =>
    get<Paginated<TxSummary>>(`/addresses/${encodeURIComponent(address)}/transactions${qs({ direction, limit, cursor })}`, 5),
  addressTransfers: (address: string, limit = 25, cursor?: number) =>
    get<Paginated<TransferDto>>(`/addresses/${encodeURIComponent(address)}/transfers${qs({ limit, cursor })}`, 5),
  addressCounterparties: (address: string, limit = 25) =>
    get<{ items: Counterparty[]; total: number }>(`/addresses/${encodeURIComponent(address)}/counterparties${qs({ limit })}`, 10),
  addressTokens: (address: string, limit = 50) =>
    get<AddressTokensResponse>(`/addresses/${encodeURIComponent(address)}/tokens${qs({ limit })}`, 10),
  addressGraph: (address: string, direction = "all", maxNodes = 40) =>
    get<ExplorerGraphResponse>(`/addresses/${encodeURIComponent(address)}/graph${qs({ direction, limit: maxNodes })}`, 10),

  getToken: (address: string) => get<TokenDetail>(`/tokens/${encodeURIComponent(address)}`, 15),
  tokenTransfers: (address: string, limit = 25, cursor?: number) =>
    get<Paginated<TransferDto>>(`/tokens/${encodeURIComponent(address)}/transfers${qs({ limit, cursor })}`, 5),
  tokenHolders: (address: string, limit = 50) =>
    get<HoldersResponse>(`/tokens/${encodeURIComponent(address)}/holders${qs({ limit })}`, 15),
  tokenHolderGraph: (address: string, maxNodes = 40) =>
    get<ExplorerGraphResponse>(`/tokens/${encodeURIComponent(address)}/holder-graph${qs({ limit: maxNodes })}`, 15),
  // Bubble map: top holders + inter-holder funding/transfer edges. Only returns
  // bubbles/edges when full-block ingestion is enabled on the backend.
  tokenBubbleMap: (address: string, maxNodes = 60) =>
    get<ExplorerGraphResponse>(`/tokens/${encodeURIComponent(address)}/bubble-map${qs({ limit: maxNodes })}`, 15),

  getContract: (address: string) => get<ContractDetail>(`/contracts/${encodeURIComponent(address)}`, 30),
  getPool: (address: string) => get<PoolDetail>(`/pools/${encodeURIComponent(address)}`, 15),
  search: (q: string, limit = 10) => get<SearchResponse>(`/search${qs({ q, limit })}`, 2),
};
