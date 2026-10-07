import type { NestEdge, NestNode } from "./types";
import { graphLevels } from "./graph-levels";

export interface LayoutPosition {
  x: number;
  y: number;
}

const BASE_RADIUS = 220;
const RING_GAP = 160;

/** Contiguous arc order on each ring — keeps like entities together. */
const ORG_ORDER: Record<string, number> = {
  liquidity_pool: 0,
  token_contract: 1,
  exchange: 2,
  bridge: 3,
  blacklisted: 4,
  labeled: 5,
  unlabeled: 6,
  wallet: 6,
  unknown: 6,
};

function hasMeaningfulLabel(node: NestNode): boolean {
  if (node.nickname && node.nickname.trim()) return true;
  const labels = node.labels?.length
    ? node.labels
    : node.label
      ? [node.label]
      : [];
  return labels.some((l) => Boolean(l) && l !== "unknown");
}

/** Organization bucket for angular sorting. */
export function nodeOrgGroup(node: NestNode): string {
  if (node.category === "liquidity_pool") return "liquidity_pool";
  if (node.category === "token_contract") return "token_contract";
  if (node.category === "exchange") return "exchange";
  if (node.category === "bridge") return "bridge";
  if (node.category === "blacklisted") return "blacklisted";
  if (hasMeaningfulLabel(node)) return "labeled";
  return "unlabeled";
}

function orgRank(node: NestNode): number {
  return ORG_ORDER[nodeOrgGroup(node)] ?? 99;
}

/** Sort a ring: category/label groups contiguous, largest first within group. */
export function sortRingNodes(nodes: NestNode[]): NestNode[] {
  return [...nodes].sort((a, b) => {
    const ga = orgRank(a);
    const gb = orgRank(b);
    if (ga !== gb) return ga - gb;

    const sa = a.holderShare ?? a.balanceUsd ?? a.txCount ?? 0;
    const sb = b.holderShare ?? b.balanceUsd ?? b.txCount ?? 0;
    if (sa !== sb) return Number(sb) - Number(sa);

    return a.address.toLowerCase().localeCompare(b.address.toLowerCase());
  });
}

/**
 * Radial layout: center node at origin, neighbors on concentric rings by level.
 * Within each ring, entities are sorted into organized arcs (LPs together,
 * token contracts together, unlabeled wallets together, etc.).
 */
export function computeRadialLayout(
  nodes: NestNode[],
  centerAddress: string,
): Map<string, LayoutPosition> {
  const positions = new Map<string, LayoutPosition>();
  const center = nodes.find((n) => n.address.toLowerCase() === centerAddress.toLowerCase());
  if (!center) return positions;

  const centerSize = nodeSize(center, true);
  positions.set(center.address, { x: -centerSize / 2, y: -centerSize / 2 });

  const byLevel = new Map<number, NestNode[]>();
  for (const node of nodes) {
    if (node.address.toLowerCase() === center.address.toLowerCase()) continue;
    const level = node.level ?? 1;
    const list = byLevel.get(level) ?? [];
    list.push(node);
    byLevel.set(level, list);
  }

  const levels = [...byLevel.keys()].sort((a, b) => a - b);
  for (const level of levels) {
    const ring = sortRingNodes(byLevel.get(level)!);

    // Count group boundaries so we can insert small angular gaps between types.
    const groups: NestNode[][] = [];
    for (const node of ring) {
      const g = nodeOrgGroup(node);
      const last = groups[groups.length - 1];
      if (!last || nodeOrgGroup(last[0]!) !== g) groups.push([node]);
      else last.push(node);
    }

    const gapWeight = 0.55; // empty slot between org groups
    const gapCount = Math.max(0, groups.length - 1);
    const totalSlots = ring.length + gapCount * gapWeight;

    const avgSize =
      ring.reduce((s, n) => s + nodeSize(n, false), 0) / Math.max(ring.length, 1);
    const minRadiusForPack = (totalSlots * (avgSize + 28)) / (2 * Math.PI);
    const radius = Math.max(BASE_RADIUS + (level - 1) * RING_GAP, minRadiusForPack);
    const step = (2 * Math.PI) / Math.max(totalSlots, 1);
    const offset = -Math.PI / 2; // start at top for a cleaner reading order

    let slot = 0;
    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi]!;
      for (const node of group) {
        const size = nodeSize(node, false);
        const angle = slot * step + offset;
        const cx = Math.cos(angle) * radius;
        const cy = Math.sin(angle) * radius;
        positions.set(node.address, {
          x: cx - size / 2,
          y: cy - size / 2,
        });
        slot += 1;
      }
      if (gi < groups.length - 1) slot += gapWeight;
    }
  }

  return positions;
}

/** Node diameter in px — log-scaled from balance or tx count. */
export function nodeSize(node: NestNode, isCenter = false): number {
  const min = isCenter ? 72 : 44;
  const max = isCenter ? 96 : 80;

  const metric =
    node.holderShare != null
      ? node.holderShare * 100
      : node.balanceUsd ?? node.txCount ?? 1;

  const log = Math.log10(Math.max(Number(metric) || 1, 1));
  const scaled = min + Math.min(log * 12, max - min);
  return Math.round(scaled);
}

/** Merge incremental graph expansion into existing graph without duplicates. */
export function mergeGraphs(
  existing: { nodes: NestNode[]; edges: NestEdge[] },
  incoming: { nodes: NestNode[]; edges: NestEdge[] },
): { nodes: NestNode[]; edges: NestEdge[] } {
  const nodeMap = new Map(existing.nodes.map((n) => [n.address.toLowerCase(), n]));
  const center = existing.nodes.find(n => n.isCenter)?.address;
  const expanded = incoming.nodes.find(n => n.isCenter);
  const offset = expanded ? nodeMap.get(expanded.address.toLowerCase())?.level ?? 0 : 0;
  for (const n of incoming.nodes) {
    const key = n.address.toLowerCase();
    if (!nodeMap.has(key)) nodeMap.set(key, { ...n, isCenter: center ? false : n.isCenter, level: offset + (n.level ?? 1) });
  }

  const edgeMap = new Map(existing.edges.map((e) => [e.id, e]));
  for (const e of incoming.edges) {
    if (!edgeMap.has(e.id)) edgeMap.set(e.id, e);
  }

  const nodes = [...nodeMap.values()];
  const levels = center ? graphLevels(nodes, [...edgeMap.values()], center) : null;
  return {
    nodes: nodes.map(n => ({ ...n, level: levels?.get(n.address.toLowerCase()) ?? n.level })),
    edges: [...edgeMap.values()],
  };
}
