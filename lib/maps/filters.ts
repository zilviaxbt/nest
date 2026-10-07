import type { MapFilters, NestGraph } from "./types";
import { finiteUsd } from "./values";

export interface UsdFilterSupport {
  /** Some non-center node carries a known balanceUsd. */
  balance: boolean;
  /** Some edge carries a known valueUsd. */
  transfer: boolean;
}

/**
 * Which USD filters a graph can honour. The indexer sets no node balanceUsd and
 * no edge valueUsd today, so a bound over a field the graph never carries would
 * hide every node or edge instead of filtering any. Such a bound is skipped.
 */
export function usdFilterSupport(graph: NestGraph | null | undefined): UsdFilterSupport {
  if (!graph) return { balance: false, transfer: false };
  const center = graph.centerAddress.toLowerCase();
  return {
    // The center is always kept, so its own value cannot make a bound meaningful.
    balance: graph.nodes.some(n => !n.isCenter && n.address.toLowerCase() !== center && finiteUsd(n.balanceUsd) != null),
    transfer: graph.edges.some(e => finiteUsd(e.valueUsd) != null),
  };
}

/** Numeric filters require known values; an unpriced relationship is not zero. */
export function applyFilters(graph: NestGraph, filters: MapFilters, hiddenAddresses: Set<string>): NestGraph {
  const usd = usdFilterSupport(graph);
  const minBalance = usd.balance ? filters.minBalance : null;
  const maxBalance = usd.balance ? filters.maxBalance : null;
  const minTransferValue = usd.transfer ? filters.minTransferValue : null;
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
    if (minBalance != null && (balance == null || balance < minBalance)) return false;
    if (maxBalance != null && (balance == null || balance > maxBalance)) return false;
    return true;
  });
  const allowed = new Set(nodes.map(n => n.address.toLowerCase()));
  const edges = graph.edges.filter(e => {
    if (!allowed.has(e.source.toLowerCase()) || !allowed.has(e.target.toLowerCase())) return false;
    const value = finiteUsd(e.valueUsd);
    return minTransferValue == null || (value != null && value >= minTransferValue);
  });
  return { ...graph, nodes, edges };
}
