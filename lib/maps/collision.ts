import type { Node } from "@xyflow/react";

type SizedNodeData = { size?: number; isCenter?: boolean };

/**
 * Push circular nodes apart so they don't overlap.
 * `pinnedIds` stay fixed (e.g. the node currently being dragged).
 * Positions are React Flow top-left; size comes from node.data.size (diameter).
 */
export function resolveCircleOverlaps(
  nodes: Node[],
  opts?: { pinnedIds?: Set<string>; iterations?: number; padding?: number },
): Node[] {
  if (nodes.length < 2) return nodes;

  const pinned = opts?.pinnedIds ?? new Set<string>();
  const iterations = opts?.iterations ?? 10;
  const padding = opts?.padding ?? 14;

  const items = nodes.map((n) => {
    const size = Math.max(24, (n.data as SizedNodeData)?.size ?? 48);
    const r = size / 2 + padding / 2;
    return {
      id: n.id,
      // Work in circle-center space.
      x: n.position.x + size / 2,
      y: n.position.y + size / 2,
      r,
      size,
      pinned: pinned.has(n.id) || Boolean((n.data as SizedNodeData)?.isCenter),
    };
  });

  for (let iter = 0; iter < iterations; iter++) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]!;
        const b = items[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        const minDist = a.r + b.r;
        if (dist >= minDist) continue;

        if (dist < 0.001) {
          // Identical centers — nudge on a stable angle from indices.
          const angle = ((i + 1) * 37 + (j + 1) * 17) * (Math.PI / 180);
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          dist = 0.001;
        }

        const overlap = minDist - dist;
        const ux = dx / dist;
        const uy = dy / dist;

        if (a.pinned && b.pinned) continue;
        if (a.pinned) {
          b.x += ux * overlap;
          b.y += uy * overlap;
        } else if (b.pinned) {
          a.x -= ux * overlap;
          a.y -= uy * overlap;
        } else {
          a.x -= ux * overlap * 0.5;
          a.y -= uy * overlap * 0.5;
          b.x += ux * overlap * 0.5;
          b.y += uy * overlap * 0.5;
        }
      }
    }
  }

  const byId = new Map(items.map((it) => [it.id, it]));
  return nodes.map((n) => {
    const it = byId.get(n.id);
    if (!it) return n;
    return {
      ...n,
      position: {
        x: it.x - it.size / 2,
        y: it.y - it.size / 2,
      },
    };
  });
}
