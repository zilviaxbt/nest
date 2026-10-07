import type { MapFilters, NestGraph } from "./types";
import { finiteUsd } from "./values";

/** Numeric filters require known values; an unpriced relationship is not zero. */
export function applyFilters(graph: NestGraph, filters: MapFilters, hiddenAddresses: Set<string>): NestGraph {
  const nodes = graph.nodes.filter(n => {
    if (n.isCenter || n.address.toLowerCase() === graph.centerAddress.toLowerCase()) return true;
    if (hiddenAddresses.has(n.address.toLowerCase())) return false;
    if (filters.excludeContracts && n.category === "token_contract") return false;
    if (filters.excludeLps && n.category === "liquidity_pool") return false;
    if (filters.hideSmallHolders && !((n.holderShare ?? 0) >= 0.005 || (finiteUsd(n.balanceUsd) ?? 0) >= 1000)) return false;
    if (filters.walletType && n.category !== filters.walletType) return false;
    if (filters.label && !n.labels?.includes(filters.label)) return false;
    if (filters.directNeighborsOnly && (n.level ?? 99) > 1) return false;
    const balance = finiteUsd(n.balanceUsd);
    if (filters.minBalance != null && (balance == null || balance < filters.minBalance)) return false;
    if (filters.maxBalance != null && (balance == null || balance > filters.maxBalance)) return false;
    return true;
  });
  const allowed = new Set(nodes.map(n => n.address.toLowerCase()));
  const edges = graph.edges.filter(e => {
    if (!allowed.has(e.source.toLowerCase()) || !allowed.has(e.target.toLowerCase())) return false;
    const value = finiteUsd(e.valueUsd);
    return filters.minTransferValue == null || (value != null && value >= filters.minTransferValue);
  });
  return { ...graph, nodes, edges };
}
