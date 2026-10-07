import { graphLabelTypes } from "@/lib/maps/labels";
import { graphLevels } from "@/lib/maps/graph-levels";
import { finiteUsd } from "@/lib/maps/values";
import type { BundleCluster, NestEdge, NestGraph, NestNode, NodeCategory } from "@/lib/maps/types";
import type { EntityType, ExplorerGraphResponse } from "./types";

/** Map a canonical EntityType to the Nest Maps node category (color/icon). */
export function entityToCategory(type: EntityType): NodeCategory {
  switch (type) {
    case "TOKEN":
      return "token_contract";
    case "LIQUIDITY_POOL":
      return "liquidity_pool";
    case "EXCHANGE":
    case "ROUTER":
    case "FACTORY":
      return "exchange";
    case "BRIDGE":
      return "bridge";
    case "CONTRACT":
    case "PROXY":
    case "IMPLEMENTATION":
    case "PROTOCOL":
    case "MULTISIG":
      return "token_contract";
    case "BURN":
      return "unknown";
    case "WALLET":
    case "DEPLOYER":
    case "TREASURY":
      return "wallet";
    default:
      return "unknown";
  }
}

/**
 * Convert the shared explorer graph contract into the Nest Maps `NestGraph` so
 * Explorer mini-graphs render with the exact same layout + node components as
 * Nest Maps. This is the interop seam between Explorer and Maps.
 */
export function explorerGraphToNest(resp: ExplorerGraphResponse): NestGraph {
  const rootId = resp.rootNode.address.toLowerCase();
  const bundledWith = resp.bundledWith ?? {};

  const nodes: NestNode[] = resp.nodes.map((n) => {
    const isCenter = n.address.toLowerCase() === rootId;
    const key = n.address.toLowerCase();
    const peers = bundledWith[key];
    return {
      address: n.address,
      category: entityToCategory(n.type),
      labels: graphLabelTypes(n.type, n.label),
      balanceUsd: finiteUsd(n.metrics?.balanceUsd),
      nickname: n.label ?? n.name ?? n.symbol ?? undefined,
      isCenter,
      level: isCenter ? 0 : 1,
      txCount: n.metrics?.transactionCount ?? n.metrics?.interactionCount,
      holderShare:
        n.metrics?.holderPercentage != null ? n.metrics.holderPercentage / 100 : undefined,
      bundledWith: peers && peers.length ? peers : undefined,
      bundleIds: peers?.length
        ? resp.bundles
            ?.filter((b) => b.members.some((m) => m.toLowerCase() === key))
            .map((b) => b.id)
        : undefined,
    };
  });

  const symbolByAddr = new Map<string, string>();
  if (resp.rootNode.symbol) {
    symbolByAddr.set(rootId, resp.rootNode.symbol);
  }
  for (const n of resp.nodes) {
    if (n.symbol) symbolByAddr.set(n.address.toLowerCase(), n.symbol);
  }

  const edges: NestEdge[] = resp.edges.map((e) => {
    const tokenAddresses = e.tokenAddresses ?? [];
    const symbols = tokenAddresses
      .map((a) => symbolByAddr.get(a.toLowerCase()))
      .filter((s): s is string => Boolean(s));
    // Token bubble maps tag every ownership edge with the root token address.
    if (!symbols.length && tokenAddresses.some((a) => a.toLowerCase() === rootId) && resp.rootNode.symbol) {
      symbols.push(resp.rootNode.symbol);
    }
    const tokenSymbol =
      symbols.length > 0
        ? [...new Set(symbols)].join(" · ")
        : e.type === "NATIVE_TRANSFER"
          ? "ETH"
          : undefined;

    return {
      id: e.id,
      source: e.source,
      target: e.target,
      value: "0",
      txCount: e.transactionCount,
      valueUsd: finiteUsd(e.valueUsd),
      timestamp: e.lastSeen ? Date.parse(e.lastSeen) : undefined,
      direction: e.direction === "INBOUND" ? "in" : e.direction === "OUTBOUND" ? "out" : "swap",
      tokenAddress: tokenAddresses[0],
      tokenSymbol,
    };
  });

  const levels = graphLevels(nodes, edges, resp.rootNode.address);
  return {
    nodes: nodes.map(n => ({ ...n, level: levels.get(n.address.toLowerCase()) ?? n.level })),
    edges,
    centerAddress: resp.rootNode.address,
    viewMode: resp.rootNode.type === "TOKEN" ? "token" : "wallet",
    generatedAt: Date.now(),
    truncated: resp.truncated,
  };
}

/** Convert backend bundle clusters (unix seconds) to Nest Maps (unix ms). */
export function explorerBundlesToNest(
  bundles: ExplorerGraphResponse["bundles"],
): BundleCluster[] {
  if (!bundles?.length) return [];
  return bundles.map((b) => ({
    id: b.id,
    reason: b.reason,
    members: b.members,
    sharedFunder: b.sharedFunder,
    windowStart: b.windowStart != null ? b.windowStart * 1000 : undefined,
    windowEnd: b.windowEnd != null ? b.windowEnd * 1000 : undefined,
    label: b.label,
  }));
}
