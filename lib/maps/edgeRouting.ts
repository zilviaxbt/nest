/**
 * Transfer-line geometry: hierarchical edge bundling with smooth curves.
 *
 * Nearby edges into a hub share a curved trunk (Holten-style), then fan to
 * leaves — so flows read as branches, not a starburst of independent spokes.
 */

export interface Point {
  x: number;
  y: number;
}

export function pointOnCircle(
  cx: number,
  cy: number,
  radius: number,
  towardX: number,
  towardY: number,
): Point {
  const dx = towardX - cx;
  const dy = towardY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.001) return { x: cx + radius, y: cy };
  const r = Math.max(4, radius);
  return { x: cx + (dx / dist) * r, y: cy + (dy / dist) * r };
}

export function offsetPerpendicular(
  p: Point,
  dx: number,
  dy: number,
  amount: number,
): Point {
  const len = Math.hypot(dx, dy) || 1;
  return {
    x: p.x + (-dy / len) * amount,
    y: p.y + (dx / len) * amount,
  };
}

function lerp(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function normalize(dx: number, dy: number): Point {
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

function controlThroughMidpoint(start: Point, end: Point, through: Point): Point {
  return {
    x: 2 * through.x - 0.5 * (start.x + end.x),
    y: 2 * through.y - 0.5 * (start.y + end.y),
  };
}

/** Circular-mean unit direction. Null if leaves span too wide (would cancel). */
function circularMeanDir(hub: Point, leaves: Point[]): Point | null {
  if (!leaves.length) return null;
  let sx = 0;
  let sy = 0;
  for (const leaf of leaves) {
    const a = Math.atan2(leaf.y - hub.y, leaf.x - hub.x);
    sx += Math.cos(a);
    sy += Math.sin(a);
  }
  const r = Math.hypot(sx, sy) / leaves.length;
  if (r < 0.45) return null;
  return normalize(sx, sy);
}

function circularMeanAngle(angles: number[]): number {
  let sx = 0;
  let sy = 0;
  for (const a of angles) {
    sx += Math.cos(a);
    sy += Math.sin(a);
  }
  return Math.atan2(sy, sx);
}

/**
 * Catmull-Rom spline → cubic Bézier SVG path (smooth flowing curves).
 */
export function pointsToSmoothPath(points: Point[]): string {
  if (points.length < 2) return "";
  if (points.length === 2) {
    return `M ${points[0]!.x},${points[0]!.y} L ${points[1]!.x},${points[1]!.y}`;
  }

  // Duplicate endpoints so the curve reaches the true first/last points.
  const pts = [points[0]!, ...points, points[points.length - 1]!];
  let d = `M ${points[0]!.x},${points[0]!.y}`;
  for (let i = 1; i < pts.length - 2; i++) {
    const p0 = pts[i - 1]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[i + 2]!;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x},${c1y} ${c2x},${c2y} ${p2.x},${p2.y}`;
  }
  return d;
}

function signedAngleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export interface BubbleRoute {
  path: string;
  labelX: number;
  labelY: number;
  handleX: number;
  handleY: number;
  start: Point;
  end: Point;
}

export interface BranchBundleInfo {
  hub: "source" | "target";
  /** Leaves sharing this sector’s curved trunk (includes this leaf). */
  siblingIds: string[];
  /** Stable sector bisector (radians). */
  trunkAngle: number;
  /** Tighter mid-fork group when the sector is dense. */
  forkSiblingIds?: string[];
}

/**
 * Route a transfer edge. When sibling centers are provided, the path follows a
 * shared hierarchical trunk then fans to the leaf with a smooth spline.
 */
export function routeBubbleEdge(opts: {
  sourceCenter: Point;
  targetCenter: Point;
  sourceRadius: number;
  targetRadius: number;
  bend?: Point | null;
  laneOffset?: number;
  hub?: "source" | "target" | null;
  trunkAngle?: number | null;
  /** Live centers of sector siblings (incl. this leaf). */
  siblingCenters?: Point[];
  /** Live centers of the mid-fork subgroup. */
  forkSiblingCenters?: Point[];
}): BubbleRoute {
  const {
    sourceCenter: sc,
    targetCenter: tc,
    sourceRadius: sr,
    targetRadius: tr,
    bend,
    laneOffset = 0,
    hub = null,
    trunkAngle = null,
    siblingCenters,
  } = opts;

  const travelDx = tc.x - sc.x;
  const travelDy = tc.y - sc.y;

  const scLane =
    laneOffset !== 0 ? offsetPerpendicular(sc, travelDx, travelDy, laneOffset) : sc;
  const tcLane =
    laneOffset !== 0 ? offsetPerpendicular(tc, travelDx, travelDy, laneOffset) : tc;

  if (bend) {
    const start = pointOnCircle(scLane.x, scLane.y, sr, bend.x, bend.y);
    const end = pointOnCircle(tcLane.x, tcLane.y, tr, bend.x, bend.y);
    const control = controlThroughMidpoint(start, end, bend);
    return {
      path: `M ${start.x},${start.y} Q ${control.x},${control.y} ${end.x},${end.y}`,
      labelX: bend.x,
      labelY: bend.y,
      handleX: bend.x,
      handleY: bend.y,
      start,
      end,
    };
  }

  // ── Fan-branch bundle (polar, non-crossing) ────────────────────────────
  // Ride a shared trunk angle, then sweep angle→leaf while radius grows.
  // Polar interpolation cannot braid/cross when leaves are angularly sorted.
  if ((hub === "source" || hub === "target") && (siblingCenters?.length ?? 0) >= 2) {
    const hubC = hub === "source" ? scLane : tcLane;
    const leafC = hub === "source" ? tcLane : scLane;
    const hubR = hub === "source" ? sr : tr;
    const leafR = hub === "source" ? tr : sr;

    const trunkDir =
      trunkAngle != null
        ? { x: Math.cos(trunkAngle), y: Math.sin(trunkAngle) }
        : circularMeanDir(hubC, siblingCenters!);

    if (trunkDir) {
      const trunkAng = trunkAngle ?? Math.atan2(trunkDir.y, trunkDir.x);
      const leafAng = Math.atan2(leafC.y - hubC.y, leafC.x - hubC.x);
      const angOff = signedAngleDiff(leafAng, trunkAng);

      const dists = siblingCenters!
        .map((l) => Math.hypot(l.x - hubC.x, l.y - hubC.y))
        .sort((a, b) => a - b);
      const medianDist = dists[Math.floor(dists.length / 2)] ?? 220;
      const minDist = dists[0] ?? medianDist;
      const leafDist = Math.hypot(leafC.x - hubC.x, leafC.y - hubC.y) || medianDist;

      // Shared peel radius for the whole sector (same trunk length).
      const peelDist = clamp(
        medianDist * 0.42,
        hubR + 56,
        Math.min(medianDist * 0.55, minDist * 0.7),
      );
      const rimDist = Math.max(leafDist - leafR, peelDist + 8);

      let laneX = 0;
      let laneY = 0;
      if (laneOffset !== 0) {
        const len = Math.hypot(trunkDir.x, trunkDir.y) || 1;
        laneX = (-trunkDir.y / len) * laneOffset;
        laneY = (trunkDir.x / len) * laneOffset;
      }

      const sampleCount = 10;
      const samples: Point[] = [];
      for (let i = 0; i <= sampleCount; i++) {
        const t = i / sampleCount; // 0 at hub rim → 1 at leaf rim
        const r = hubR + (rimDist - hubR) * t;
        const peelT = (peelDist - hubR) / Math.max(rimDist - hubR, 1);
        let ang = trunkAng;
        if (t > peelT) {
          const u = (t - peelT) / Math.max(1 - peelT, 0.001);
          // Smoothstep: slow peel, then ease into the leaf angle.
          const eased = u * u * (3 - 2 * u);
          ang = trunkAng + angOff * eased;
        }
        samples.push({
          x: hubC.x + Math.cos(ang) * r + laneX,
          y: hubC.y + Math.sin(ang) * r + laneY,
        });
      }

      // Snap endpoints exactly to bubble rims.
      samples[0] = {
        x: hubC.x + trunkDir.x * hubR + laneX,
        y: hubC.y + trunkDir.y * hubR + laneY,
      };
      samples[samples.length - 1] = pointOnCircle(
        leafC.x,
        leafC.y,
        leafR,
        samples[samples.length - 2]!.x,
        samples[samples.length - 2]!.y,
      );

      const ordered = hub === "source" ? samples : [...samples].reverse();
      const path = pointsToSmoothPath(ordered);
      const label = ordered[Math.floor(ordered.length * 0.62)] ?? ordered[0]!;

      return {
        path,
        labelX: label.x,
        labelY: label.y,
        handleX: label.x,
        handleY: label.y,
        start: ordered[0]!,
        end: ordered[ordered.length - 1]!,
      };
    }
  }

  // ── Fallback: pronounced single curve (still not a hard spoke) ─────────
  const start = pointOnCircle(scLane.x, scLane.y, sr, tcLane.x, tcLane.y);
  const end = pointOnCircle(tcLane.x, tcLane.y, tr, scLane.x, scLane.y);
  const dist = Math.hypot(travelDx, travelDy) || 1;
  const mid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
  const arcAmount = Math.min(56, dist * 0.22);
  const through = offsetPerpendicular(mid, end.x - start.x, end.y - start.y, arcAmount);
  const control = controlThroughMidpoint(start, end, through);

  return {
    path: `M ${start.x},${start.y} Q ${control.x},${control.y} ${end.x},${end.y}`,
    labelX: through.x,
    labelY: through.y,
    handleX: through.x,
    handleY: through.y,
    start,
    end,
  };
}

export function computeNodeDegrees(
  edges: Array<{ source: string; target: string }>,
): Map<string, number> {
  const deg = new Map<string, number>();
  for (const e of edges) {
    const a = e.source.toLowerCase();
    const b = e.target.toLowerCase();
    if (a === b) continue;
    deg.set(a, (deg.get(a) ?? 0) + 1);
    deg.set(b, (deg.get(b) ?? 0) + 1);
  }
  return deg;
}

export function pickEdgeHub(
  source: string,
  target: string,
  degrees: Map<string, number>,
  centerAddress: string | null,
): "source" | "target" | null {
  const s = source.toLowerCase();
  const t = target.toLowerCase();
  const center = centerAddress?.toLowerCase() ?? null;
  if (center && s === center) return "source";
  if (center && t === center) return "target";
  const ds = degrees.get(s) ?? 0;
  const dt = degrees.get(t) ?? 0;
  if (ds >= 2 && ds >= dt) return "source";
  if (dt >= 2 && dt > ds) return "target";
  return null;
}

function posOf(positions: Map<string, Point>, addr: string): Point | undefined {
  return (
    positions.get(addr) ??
    positions.get(addr.toLowerCase()) ??
    [...positions.entries()].find(([k]) => k.toLowerCase() === addr.toLowerCase())?.[1]
  );
}

/**
 * Assign branch groups around each hub.
 * Prefer org-type cohorts (LPs / token contracts / unlabeled / …) so trunks
 * never mix different entity kinds. Wide cohorts are split by angle.
 */
export function assignBranchBundles(
  edges: Array<{ id: string; source: string; target: string }>,
  positions: Map<string, Point>,
  degrees: Map<string, number>,
  centerAddress: string | null,
  /** Optional leaf address → org group (from layout.nodeOrgGroup). */
  leafGroups?: Map<string, string>,
  /** Max angular span (rad) before splitting a cohort. ~70°. */
  maxSpanRad = 1.22,
): Map<string, BranchBundleInfo> {
  const out = new Map<string, BranchBundleInfo>();

  type EdgeRef = {
    id: string;
    hub: "source" | "target";
    leaf: string;
    angle: number;
    org: string;
  };
  const byHub = new Map<string, EdgeRef[]>();

  for (const e of edges) {
    const hubSide = pickEdgeHub(e.source, e.target, degrees, centerAddress);
    if (!hubSide) continue;
    const hubAddr = (hubSide === "source" ? e.source : e.target).toLowerCase();
    const leafAddr = (hubSide === "source" ? e.target : e.source).toLowerCase();
    const hp = posOf(positions, hubAddr);
    const lp = posOf(positions, leafAddr);
    if (!hp || !lp) continue;

    const angle = Math.atan2(lp.y - hp.y, lp.x - hp.x);
    const org =
      leafGroups?.get(leafAddr) ??
      leafGroups?.get(e.source.toLowerCase()) ??
      leafGroups?.get(e.target.toLowerCase()) ??
      "unlabeled";
    const list = byHub.get(hubAddr) ?? [];
    list.push({ id: e.id, hub: hubSide, leaf: leafAddr, angle, org });
    byHub.set(hubAddr, list);
  }

  const commitCluster = (cluster: EdgeRef[]) => {
    if (cluster.length === 0) return;
    if (cluster.length === 1) {
      const ref = cluster[0]!;
      out.set(ref.id, {
        hub: ref.hub,
        siblingIds: [ref.leaf],
        trunkAngle: ref.angle,
      });
      return;
    }
    cluster.sort((a, b) => a.angle - b.angle);
    const siblingIds = [...new Set(cluster.map((c) => c.leaf))];
    const trunkAngle = circularMeanAngle(cluster.map((c) => c.angle));
    for (const ref of cluster) {
      out.set(ref.id, { hub: ref.hub, siblingIds, trunkAngle });
    }
  };

  for (const group of byHub.values()) {
    // 1) Split by organization type — never mix LPs with unlabeled, etc.
    const byOrg = new Map<string, EdgeRef[]>();
    for (const ref of group) {
      const list = byOrg.get(ref.org) ?? [];
      list.push(ref);
      byOrg.set(ref.org, list);
    }

    for (const orgEdges of byOrg.values()) {
      orgEdges.sort((a, b) => a.angle - b.angle);

      // 2) Split wide arcs so a full half-ring of unlabeled wallets
      //    becomes several tidy fans instead of one cancelled trunk.
      let cluster: EdgeRef[] = [];
      const flush = () => {
        if (cluster.length) commitCluster(cluster);
        cluster = [];
      };

      for (const ref of orgEdges) {
        if (cluster.length === 0) {
          cluster.push(ref);
          continue;
        }
        const first = cluster[0]!;
        const span = signedAngleDiff(ref.angle, first.angle);
        const gap = signedAngleDiff(ref.angle, cluster[cluster.length - 1]!.angle);
        if (span > maxSpanRad || gap > maxSpanRad * 0.55) {
          flush();
          cluster.push(ref);
        } else {
          cluster.push(ref);
        }
      }
      flush();
    }
  }

  return out;
}

export function assignHighwayLanes(
  edges: Array<{ id: string; source: string; target: string }>,
  halfGap = 4.5,
): Map<string, number> {
  const byPair = new Map<string, typeof edges>();
  for (const e of edges) {
    const a = e.source.toLowerCase();
    const b = e.target.toLowerCase();
    if (a === b) continue;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const list = byPair.get(key) ?? [];
    list.push(e);
    byPair.set(key, list);
  }

  const lanes = new Map<string, number>();
  for (const group of byPair.values()) {
    if (group.length < 2) {
      for (const e of group) lanes.set(e.id, 0);
      continue;
    }

    const forward: typeof edges = [];
    const backward: typeof edges = [];
    for (const e of group) {
      if (e.source.toLowerCase() < e.target.toLowerCase()) forward.push(e);
      else backward.push(e);
    }

    if (forward.length && backward.length && group.length === 2) {
      lanes.set(forward[0]!.id, halfGap);
      lanes.set(backward[0]!.id, halfGap);
      continue;
    }

    const n = group.length;
    group.forEach((e, i) => {
      const offset = (i - (n - 1) / 2) * (halfGap * 1.6);
      lanes.set(e.id, offset);
    });
  }

  return lanes;
}
