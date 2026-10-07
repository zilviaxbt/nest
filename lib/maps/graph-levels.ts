import type { NestEdge, NestNode } from "./types";

/** Shortest undirected relationship distance from the current graph center. */
export function graphLevels(nodes: NestNode[], edges: NestEdge[], center: string): Map<string, number> {
  const neighbors = new Map(nodes.map(n => [n.address.toLowerCase(), new Set<string>()]));
  for (const edge of edges) {
    const source = edge.source.toLowerCase(), target = edge.target.toLowerCase();
    if (!neighbors.has(source) || !neighbors.has(target)) continue;
    neighbors.get(source)!.add(target);
    neighbors.get(target)!.add(source);
  }
  const root = center.toLowerCase();
  const levels = new Map<string, number>([[root, 0]]);
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i]!;
    for (const neighbor of neighbors.get(key) ?? []) {
      if (levels.has(neighbor)) continue;
      levels.set(neighbor, levels.get(key)! + 1);
      queue.push(neighbor);
    }
  }
  return levels;
}
