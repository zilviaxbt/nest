"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MarkerType, type Edge, type Node } from "@xyflow/react";
import { NODE_COLORS, NODE_GLOW } from "@/lib/maps/constants";
import {
  assignBranchBundles,
  assignHighwayLanes,
  computeNodeDegrees,
} from "@/lib/maps/edgeRouting";
import { computeRadialLayout, nodeOrgGroup, nodeSize } from "@/lib/maps/layout";
import type { MapFilters, MapsDataSource, NestEdge, NestGraph, NestNode } from "@/lib/maps/types";
import { useNestMaps } from "./useNestMapsStore";

function applyFilters(
  graph: NestGraph,
  filters: MapFilters,
  hiddenAddresses: Set<string>,
): NestGraph {
  let nodes = [...graph.nodes];
  let edges = [...graph.edges];

  if (hiddenAddresses.size > 0) {
    nodes = nodes.filter(
      (n) => n.isCenter || !hiddenAddresses.has(n.address.toLowerCase()),
    );
  }
  if (filters.excludeContracts) {
    nodes = nodes.filter((n) => n.category !== "token_contract");
  }
  if (filters.excludeLps) {
    nodes = nodes.filter((n) => n.category !== "liquidity_pool");
  }
  if (filters.hideSmallHolders) {
    nodes = nodes.filter(
      (n) => n.isCenter || (n.holderShare ?? 0) >= 0.005 || (n.balanceUsd ?? 0) >= 1000,
    );
  }
  if (filters.walletType) {
    nodes = nodes.filter((n) => n.isCenter || n.category === filters.walletType);
  }
  if (filters.label) {
    nodes = nodes.filter((n) => n.isCenter || n.labels?.includes(filters.label!));
  }
  if (filters.directNeighborsOnly) {
    nodes = nodes.filter((n) => n.isCenter || (n.level ?? 99) <= 1);
  }

  const allowed = new Set(nodes.map((n) => n.address.toLowerCase()));
  edges = edges.filter(
    (e) => allowed.has(e.source.toLowerCase()) && allowed.has(e.target.toLowerCase()),
  );

  return { ...graph, nodes, edges };
}

function toFlowNode(
  node: NestNode,
  centerAddress: string,
  selected: string | null,
  hovered: string | null,
  showLabels: boolean,
  position: { x: number; y: number },
  related: Set<string>,
  hasFocus: boolean,
  bundleMembers: Set<string>,
): Node {
  const key = node.address.toLowerCase();
  const isCenter = key === centerAddress.toLowerCase();
  const isSelected = selected?.toLowerCase() === key;
  const isHovered = hovered?.toLowerCase() === key;
  const isRelated = related.has(key);
  const inBundleHighlight = bundleMembers.has(key);
  const isDimmed = (hasFocus || bundleMembers.size > 0) && !isRelated && !inBundleHighlight && !isCenter;
  const size = nodeSize(node, isCenter);
  const isBundled = Boolean(node.bundledWith && node.bundledWith.length > 0);

  let nodeType = "walletNode";
  if (node.category === "token_contract") nodeType = "tokenNode";
  else if (node.category === "liquidity_pool") nodeType = "poolNode";
  else if (node.category === "exchange") nodeType = "walletNode";

  return {
    id: node.address,
    type: nodeType,
    position,
    draggable: true,
    selectable: true,
    data: {
      node,
      size,
      color: NODE_COLORS[node.category],
      glow: NODE_GLOW[node.category],
      showLabel: showLabels,
      isSelected,
      isHovered,
      isCenter,
      isRelated,
      isDimmed,
      isBundled,
      inBundleHighlight,
    },
    selected: isSelected,
  };
}

function edgeStroke(edge: NestEdge, highlighted: boolean): string {
  if (highlighted) return "#22d3ee";
  if (edge.direction === "in") return "#3ecf8e";
  if (edge.direction === "out") return "#f0754a";
  return "#6b7c93";
}

function toFlowEdge(
  edge: NestEdge,
  animate: boolean,
  highlighted: boolean,
  dimmed: boolean,
  laneOffset: number,
  showTransferLabels: boolean,
  branch: {
    hub: "source" | "target" | null;
    siblingIds: string[];
    trunkAngle: number | null;
    forkSiblingIds: string[];
  },
): Edge {
  const color = edgeStroke(edge, highlighted);
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: "transferEdge",
    // Keep RF `animated` off — motion is owned by `.nest-edge-flowing` so we
    // don't fight XYFlow's default dash/stroke overrides.
    animated: false,
    data: {
      edge,
      highlighted,
      dimmed,
      animate,
      laneOffset,
      showTransferLabels,
      hub: branch.hub,
      siblingIds: branch.siblingIds,
      trunkAngle: branch.trunkAngle,
      forkSiblingIds: branch.forkSiblingIds,
    },
    markerEnd: {
      type: MarkerType.ArrowClosed,
      width: 12,
      height: 12,
      color,
    },
  };
}

export function useNestGraphFlow() {
  const {
    graph,
    centerAddress,
    selectedAddress,
    hoveredAddress,
    filters,
    settings,
    hiddenAddresses,
    highlightedBundleId,
    tokenDetails,
  } = useNestMaps();

  const hiddenSet = useMemo(() => new Set(hiddenAddresses), [hiddenAddresses]);

  const filteredGraph = useMemo(
    () => (graph ? applyFilters(graph, filters, hiddenSet) : null),
    [graph, filters, hiddenSet],
  );

  const layout = useMemo(() => {
    if (!filteredGraph || !centerAddress) return new Map();
    return computeRadialLayout(filteredGraph.nodes, centerAddress);
  }, [filteredGraph, centerAddress]);

  const bundleMembers = useMemo(() => {
    const set = new Set<string>();
    if (!highlightedBundleId || !tokenDetails?.bundles) return set;
    const cluster = tokenDetails.bundles.find((b) => b.id === highlightedBundleId);
    if (!cluster) return set;
    for (const m of cluster.members) set.add(m.toLowerCase());
    if (cluster.sharedFunder) set.add(cluster.sharedFunder.toLowerCase());
    return set;
  }, [highlightedBundleId, tokenDetails?.bundles]);

  const relatedAddresses = useMemo(() => {
    const related = new Set<string>();
    const focus = hoveredAddress ?? selectedAddress;
    if (!focus || !filteredGraph) return related;

    related.add(focus.toLowerCase());
    for (const e of filteredGraph.edges) {
      if (e.source.toLowerCase() === focus.toLowerCase()) {
        related.add(e.target.toLowerCase());
      }
      if (e.target.toLowerCase() === focus.toLowerCase()) {
        related.add(e.source.toLowerCase());
      }
    }
    // Include bundle peers of the focused node.
    const focusNode = filteredGraph.nodes.find(
      (n) => n.address.toLowerCase() === focus.toLowerCase(),
    );
    for (const peer of focusNode?.bundledWith ?? []) {
      related.add(peer.toLowerCase());
    }
    return related;
  }, [hoveredAddress, selectedAddress, filteredGraph]);

  const hasFocus = Boolean(hoveredAddress ?? selectedAddress);

  const { nodes, edges } = useMemo(() => {
    if (!filteredGraph || !centerAddress) {
      return { nodes: [] as Node[], edges: [] as Edge[] };
    }

    const flowNodes = filteredGraph.nodes.map((n) => {
      const pos = layout.get(n.address) ?? { x: 0, y: 0 };
      return toFlowNode(
        n,
        centerAddress,
        selectedAddress,
        hoveredAddress,
        settings.showLabels,
        pos,
        relatedAddresses,
        hasFocus,
        bundleMembers,
      );
    });

    const highwayLanes = assignHighwayLanes(filteredGraph.edges, 4.5);
    const degrees = computeNodeDegrees(filteredGraph.edges);
    // Bubble centers for angular sector membership.
    const posForBundle = new Map<string, { x: number; y: number }>();
    for (const n of filteredGraph.nodes) {
      const p = layout.get(n.address);
      if (!p) continue;
      const isCenter = n.address.toLowerCase() === centerAddress.toLowerCase();
      const size = nodeSize(n, isCenter);
      posForBundle.set(n.address.toLowerCase(), {
        x: p.x + size / 2,
        y: p.y + size / 2,
      });
    }
    const leafGroups = new Map<string, string>();
    for (const n of filteredGraph.nodes) {
      leafGroups.set(n.address.toLowerCase(), nodeOrgGroup(n));
    }
    const branchBundles = assignBranchBundles(
      filteredGraph.edges,
      posForBundle,
      degrees,
      centerAddress,
      leafGroups,
    );

    const flowEdges = filteredGraph.edges.map((e) => {
      const highlighted =
        (relatedAddresses.has(e.source.toLowerCase()) &&
          relatedAddresses.has(e.target.toLowerCase())) ||
        (bundleMembers.has(e.source.toLowerCase()) &&
          bundleMembers.has(e.target.toLowerCase()));
      const dimmed =
        (hasFocus || bundleMembers.size > 0) && !highlighted;
      const branch = branchBundles.get(e.id);
      return toFlowEdge(
        e,
        settings.animateEdges,
        highlighted,
        dimmed,
        highwayLanes.get(e.id) ?? 0,
        settings.showTransferLabels,
        {
          hub: branch?.hub ?? null,
          siblingIds: branch?.siblingIds ?? [],
          trunkAngle: branch?.trunkAngle ?? null,
          forkSiblingIds: branch?.forkSiblingIds ?? [],
        },
      );
    });

    return { nodes: flowNodes, edges: flowEdges };
  }, [
    filteredGraph,
    centerAddress,
    layout,
    selectedAddress,
    hoveredAddress,
    settings.showLabels,
    settings.showTransferLabels,
    settings.animateEdges,
    relatedAddresses,
    hasFocus,
    bundleMembers,
  ]);

  /** Stable key for graph membership — positions should reset only when this changes. */
  const structureKey = useMemo(() => {
    if (!filteredGraph || !centerAddress) return "";
    const nodeIds = filteredGraph.nodes.map((n) => n.address.toLowerCase()).sort();
    const edgeIds = filteredGraph.edges.map((e) => e.id).sort();
    // layout:org-v2 — category-grouped ring sort; bump to force fresh positions.
    return `layout:org-v2:${filteredGraph.viewMode}:${centerAddress.toLowerCase()}:${nodeIds.join(",")}:${edgeIds.join(",")}`;
  }, [filteredGraph, centerAddress]);

  return { nodes, edges, graph: filteredGraph, structureKey };
}

export function useNestSearch(source: MapsDataSource) {
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<
    import("@/lib/maps/types").SearchSuggestion[]
  >([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (query.length < 2) {
      setSuggestions([]);
      return;
    }

    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(
          `/api/maps/search?q=${encodeURIComponent(query)}&source=${source}`,
        );
        const data = await res.json();
        setSuggestions(data.suggestions ?? []);
      } catch {
        setSuggestions([]);
      } finally {
        setLoading(false);
      }
    }, 200);

    return () => clearTimeout(timer);
  }, [query, source]);

  return { query, setQuery, suggestions, loading };
}

export function usePanelResize(initialWidth: number, min = 280, max = 600) {
  const [width, setWidth] = useState(initialWidth);
  const [dragging, setDragging] = useState(false);

  const onMouseDown = useCallback(() => setDragging(true), []);

  useEffect(() => {
    if (!dragging) return;

    const onMove = (e: MouseEvent) => {
      const next = window.innerWidth - e.clientX;
      setWidth(Math.min(max, Math.max(min, next)));
    };
    const onUp = () => setDragging(false);

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging, min, max]);

  return { width, onMouseDown, dragging };
}

/** Fetch live token holdings when the Portfolio tab is open. */
export function useWalletPortfolio(address: string | null, enabled: boolean) {
  const { dataSource, walletDetails } = useNestMaps();
  const [holdings, setHoldings] = useState<import("@/lib/maps/types").TokenHolding[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || !address) {
      setHoldings([]);
      return;
    }

    let cancelled = false;
    setLoading(true);

    const load = async () => {
      try {
        const [balRes, nodeRes] = await Promise.all([
          fetch(`/api/wallet-balances?address=${encodeURIComponent(address)}`).then((r) =>
            r.ok ? r.json() : null,
          ),
          fetch(
            `/api/maps/node/${encodeURIComponent(address)}?source=${dataSource}`,
          ).then((r) => (r.ok ? r.json() : null)),
        ]);

        if (cancelled) return;

        const merged = new Map<string, import("@/lib/maps/types").TokenHolding>();

        for (const t of nodeRes?.wallet?.tokensHeld ?? []) {
          merged.set(t.tokenAddress.toLowerCase(), t);
        }

        for (const b of balRes?.balances ?? []) {
          const key = (b.assetId ?? b.symbol).toLowerCase();
          if (!merged.has(key)) {
            merged.set(key, {
              tokenAddress: b.assetId,
              symbol: b.symbol,
              name: b.symbol,
              balance: String(b.balance),
              balanceUsd: null,
              decimals: 18,
            });
          }
        }

        if (merged.size === 0 && walletDetails?.address.toLowerCase() === address.toLowerCase()) {
          for (const t of walletDetails.tokensHeld) {
            merged.set(t.tokenAddress.toLowerCase(), t);
          }
        }

        setHoldings([...merged.values()].sort((a, b) => {
          const aNum = parseFloat(a.balance) || 0;
          const bNum = parseFloat(b.balance) || 0;
          return bNum - aNum;
        }));
      } catch {
        if (!cancelled) setHoldings(walletDetails?.tokensHeld ?? []);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [address, enabled, dataSource, walletDetails]);

  return { holdings, loading };
}
