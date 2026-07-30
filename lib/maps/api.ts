/**
 * Nest Maps API client — all graph data flows through these fetchers.
 */

import { appendSourceParam } from "./data-source";
import type {
  GraphExpandRequest,
  HoldersResponse,
  LabelsResponse,
  MapFilters,
  MapsDataSource,
  NodeDetailsResponse,
  SearchResponse,
  TimeRange,
  TokenMapResponse,
  TransfersResponse,
  ViewMode,
  WalletMapResponse,
} from "./types";

async function mapsFetch<T>(
  path: string,
  source: MapsDataSource,
  init?: RequestInit,
): Promise<T> {
  const url = appendSourceParam(path, source);
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

export function fetchWalletMap(
  address: string,
  source: MapsDataSource,
  timeRange?: TimeRange,
): Promise<WalletMapResponse> {
  const params = new URLSearchParams();
  if (timeRange) params.set("timeRange", timeRange);
  const q = params.toString();
  return mapsFetch(
    `/api/maps/wallet/${encodeURIComponent(address)}${q ? `?${q}` : ""}`,
    source,
  );
}

export function fetchTokenMap(
  address: string,
  source: MapsDataSource,
  timeRange?: TimeRange,
): Promise<TokenMapResponse> {
  const params = new URLSearchParams();
  if (timeRange) params.set("timeRange", timeRange);
  const q = params.toString();
  return mapsFetch(
    `/api/maps/token/${encodeURIComponent(address)}${q ? `?${q}` : ""}`,
    source,
  );
}

export function fetchNodeDetails(
  address: string,
  source: MapsDataSource,
): Promise<NodeDetailsResponse> {
  return mapsFetch(`/api/maps/node/${encodeURIComponent(address)}`, source);
}

export function fetchLabels(
  addresses: string[],
  source: MapsDataSource,
): Promise<LabelsResponse> {
  return mapsFetch(
    `/api/maps/labels?addresses=${addresses.map(encodeURIComponent).join(",")}`,
    source,
  );
}

export function fetchTransfers(
  address: string,
  source: MapsDataSource,
  opts?: { page?: number; pageSize?: number; token?: string },
): Promise<TransfersResponse> {
  const params = new URLSearchParams({ address });
  if (opts?.page != null) params.set("page", String(opts.page));
  if (opts?.pageSize != null) params.set("pageSize", String(opts.pageSize));
  if (opts?.token) params.set("token", opts.token);
  return mapsFetch(`/api/maps/transfers?${params}`, source);
}

export function fetchHolders(
  tokenAddress: string,
  source: MapsDataSource,
  limit = 50,
): Promise<HoldersResponse> {
  return mapsFetch(
    `/api/maps/holders?token=${encodeURIComponent(tokenAddress)}&limit=${limit}`,
    source,
  );
}

export function fetchGraphExpand(
  req: GraphExpandRequest,
  source: MapsDataSource,
): Promise<{ graph: import("./types").NestGraph }> {
  return mapsFetch("/api/maps/graph", source, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...req, source }),
  });
}

export function fetchSearchSuggestions(
  query: string,
  source: MapsDataSource,
): Promise<SearchResponse> {
  return mapsFetch(`/api/maps/search?q=${encodeURIComponent(query)}`, source);
}

/** Build query string from active filters (future backend support). */
export function filtersToParams(filters: MapFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (filters.minBalance != null) p.set("minBalance", String(filters.minBalance));
  if (filters.maxBalance != null) p.set("maxBalance", String(filters.maxBalance));
  if (filters.minTransferValue != null) p.set("minTransferValue", String(filters.minTransferValue));
  if (filters.token) p.set("token", filters.token);
  if (filters.walletType) p.set("walletType", filters.walletType);
  if (filters.label) p.set("label", filters.label);
  if (filters.excludeContracts) p.set("excludeContracts", "1");
  if (filters.excludeLps) p.set("excludeLps", "1");
  if (filters.hideSmallHolders) p.set("hideSmallHolders", "1");
  if (filters.directNeighborsOnly) p.set("directNeighborsOnly", "1");
  return p;
}

export function resolveSearchTarget(
  input: string,
  viewMode: ViewMode,
): { address: string; mode: ViewMode } {
  const trimmed = input.trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
    return { address: trimmed, mode: viewMode };
  }
  return { address: trimmed, mode: viewMode };
}
