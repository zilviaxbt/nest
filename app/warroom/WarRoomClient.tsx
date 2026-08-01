"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import {
  Background,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { RotateCcw } from "lucide-react";

import { usePoll } from "@/lib/hooks/usePoll";
import { alertsForNode, nodeStatus, statusLabel, type WarRoomNodeId } from "@/lib/warroom/health";
import type { WarRoomSnapshot } from "@/lib/warroom/types";
import { DetailDrawer } from "./DetailDrawer";
import { DASH, fmtBytes, fmtDuration, fmtInt, fmtMs, fmtPct, fmtRate } from "./format";
import { warRoomEdgeTypes } from "./WarRoomEdge";
import { warRoomNodeTypes, type WarRoomNodeData, type WarRoomStatLine } from "./WarRoomNode";

const POLL_MS = 5000;

/* ------------------------- fixed, hand-tuned layout ------------------------ */
// A schematic, not a hairball: RPC sources → roles → stores → api → web → browser.

const POS: Record<WarRoomNodeId, { x: number; y: number }> = {
  rpc: { x: 0, y: 80 },
  archive: { x: 0, y: 290 },
  indexer: { x: 300, y: 30 },
  explorer: { x: 300, y: 255 },
  postgres: { x: 610, y: 105 },
  sqlite: { x: 610, y: 330 },
  api: { x: 905, y: 130 },
  redis: { x: 905, y: 340 },
  web: { x: 1200, y: 155 },
  browser: { x: 1485, y: 175 },
};

function warnTone(v: number | null, warnAt: number, alertAt: number): WarRoomStatLine["tone"] {
  if (v == null) return undefined;
  if (v >= alertAt) return "alert";
  if (v >= warnAt) return "warn";
  return undefined;
}

function buildNodes(snapshot: WarRoomSnapshot | null, selected: WarRoomNodeId | null): Node[] {
  const archiveLive = snapshot?.rpc.provider === "self-hosted-node";

  const statFor: Record<WarRoomNodeId, { subtitle?: string; stats: WarRoomStatLine[] }> = {
    rpc: {
      subtitle: archiveLive ? "hosted endpoint · relieved" : "hosted endpoint",
      stats: snapshot
        ? [
            { label: "calls / min", value: fmtRate(snapshot.rpc.callsPerMin) },
            { label: "avg", value: fmtMs(snapshot.rpc.avgMs) },
            {
              label: "budget used",
              value: fmtPct(snapshot.rpc.budgetUsedActualPercent),
              tone: warnTone(snapshot.rpc.budgetUsedActualPercent, 80, 100),
            },
          ]
        : [],
    },
    archive: {
      subtitle: archiveLive
        ? "loopback :8547 · serving the backend"
        : "standing by — syncing off-site",
      stats: [],
    },
    indexer: {
      subtitle: "LogPoller → batched flush · :9090 monitor",
      stats: snapshot
        ? [
            {
              label: "behind",
              value: fmtInt(snapshot.indexer.blocksBehind),
              tone: warnTone(snapshot.indexer.blocksBehind, 101, 5001),
            },
            { label: "blocks / min", value: fmtRate(snapshot.indexer.blocksPerMin) },
            { label: "swaps / min", value: fmtRate(snapshot.indexer.swapsPerMin) },
            {
              label: "backfills",
              value:
                snapshot.indexer.backfillActive == null
                  ? DASH
                  : `${snapshot.indexer.backfillActive} active`,
            },
          ]
        : [],
    },
    explorer: {
      subtitle: "CoreIndexer · relationships · NFTs",
      stats: snapshot
        ? [
            {
              label: "lag",
              value: fmtInt(snapshot.explorer.lag),
              tone: warnTone(snapshot.explorer.lag, 101, 5001),
            },
            { label: "blocks", value: fmtInt(snapshot.explorer.blockCount) },
            { label: "txs", value: fmtInt(snapshot.explorer.transactionCount) },
          ]
        : [],
    },
    postgres: {
      subtitle: "nest-pg · shared store",
      stats: snapshot
        ? [
            {
              label: "swap rows",
              value: fmtInt(snapshot.stores.dexTables.find((t) => t.table === "swaps")?.rows ?? null),
            },
            {
              label: "tx rows",
              value: fmtInt(
                snapshot.stores.explorerTables.find((t) => t.table === "transactions")?.rows ?? null,
              ),
            },
            {
              label: "blocks",
              value: fmtInt(
                snapshot.stores.explorerTables.find((t) => t.table === "blocks")?.rows ?? null,
              ),
            },
          ]
        : [],
    },
    sqlite: {
      subtitle: "watermarks · meta remnant",
      stats: snapshot ? [{ label: "on disk", value: fmtBytes(snapshot.stores.sqliteBytes) }] : [],
    },
    redis: {
      subtitle: "nest-redis · cache · rate limits · social",
      stats: [],
    },
    api: {
      subtitle: "REST :4000 · Analytics + Explorer reads",
      stats: snapshot
        ? [
            { label: "uptime", value: fmtDuration(snapshot.api.uptimeSec) },
            { label: "req / min", value: fmtRate(snapshot.api.requestsPerMin) },
            { label: "avg", value: fmtMs(snapshot.api.avgLatencyMs) },
          ]
        : [],
    },
    web: {
      subtitle: "Next.js :3000 · BFF · SSR · social stores",
      stats: snapshot
        ? [
            { label: "req / min", value: fmtRate(snapshot.web.trafficPerMin) },
            {
              label: "pressure",
              value: snapshot.web.pressure ?? DASH,
              tone:
                snapshot.web.pressure === "critical"
                  ? "alert"
                  : snapshot.web.pressure === "high"
                    ? "warn"
                    : undefined,
            },
          ]
        : [],
    },
    browser: {
      subtitle: "the audience",
      stats: [],
    },
  };

  const titles: Record<WarRoomNodeId, string> = {
    rpc: "Hosted RPC",
    archive: "Nitro archive",
    indexer: "Indexer",
    explorer: "Explorer",
    postgres: "Postgres",
    sqlite: "SQLite",
    redis: "Redis",
    api: "REST API",
    web: "Web app",
    browser: "Browser",
  };

  return (Object.keys(POS) as WarRoomNodeId[]).map((id) => {
    const status = snapshot ? nodeStatus(snapshot, id) : "down";
    const alertCount = snapshot
      ? alertsForNode(snapshot, id).filter((a) => a.level !== "info").length
      : 0;
    const data: WarRoomNodeData = {
      title: titles[id],
      subtitle: statFor[id].subtitle,
      stats: statFor[id].stats,
      status,
      statusText: snapshot ? statusLabel(status) : "…",
      alertCount,
      ghost: id === "archive" && !archiveLive,
    };
    return {
      id,
      type: "warroomNode",
      position: POS[id],
      data,
      draggable: false,
      selected: selected === id,
    };
  });
}

function buildEdges(snapshot: WarRoomSnapshot | null): Edge[] {
  const provider = snapshot?.rpc.provider ?? null;
  const rpcFlowing = (snapshot?.rpc.callsPerMin ?? 0) > 0;
  const hostedFeeding = provider === "hosted" && rpcFlowing;
  const archiveFeeding = provider === "self-hosted-node";
  const indexerWriting =
    (snapshot?.indexer.blocksPerMin ?? 0) > 0 || (snapshot?.indexer.swapsPerMin ?? 0) > 0;
  const explorerWriting = (snapshot?.explorer.blocksPerMin ?? 0) > 0;
  const apiUp = snapshot?.api.reachable ?? false;

  const spec: Array<{ id: string; source: WarRoomNodeId; target: WarRoomNodeId; active: boolean }> = [
    { id: "hosted-indexer", source: "rpc", target: "indexer", active: hostedFeeding },
    { id: "hosted-explorer", source: "rpc", target: "explorer", active: hostedFeeding },
    { id: "archive-indexer", source: "archive", target: "indexer", active: archiveFeeding },
    { id: "indexer-postgres", source: "indexer", target: "postgres", active: indexerWriting },
    { id: "indexer-sqlite", source: "indexer", target: "sqlite", active: false },
    { id: "explorer-postgres", source: "explorer", target: "postgres", active: explorerWriting },
    { id: "postgres-api", source: "postgres", target: "api", active: apiUp },
    { id: "api-web", source: "api", target: "web", active: apiUp },
    { id: "redis-web", source: "redis", target: "web", active: false },
    { id: "web-browser", source: "web", target: "browser", active: true },
  ];

  return spec.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    type: "warroomEdge",
    data: { active: e.active },
    focusable: false,
  }));
}

/* --------------------------------- canvas --------------------------------- */

function WarRoomCanvas({
  snapshot,
  selected,
  onSelect,
}: {
  snapshot: WarRoomSnapshot | null;
  selected: WarRoomNodeId | null;
  onSelect: (id: WarRoomNodeId | null) => void;
}) {
  const { fitView } = useReactFlow();

  const nodes = useMemo(() => buildNodes(snapshot, selected), [snapshot, selected]);
  const edges = useMemo(() => buildEdges(snapshot), [snapshot]);

  const resetView = useCallback(() => {
    fitView({ padding: 0.15, maxZoom: 1, duration: 220 });
  }, [fitView]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={warRoomNodeTypes}
      edgeTypes={warRoomEdgeTypes}
      fitView
      fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
      minZoom={0.25}
      maxZoom={1.75}
      nodesDraggable={false}
      nodesConnectable={false}
      /* Selection is ours (onNodeClick → node.selected): RF's internal
         selection would emit changes a controlled flow has no handler for. */
      elementsSelectable={false}
      panOnDrag
      selectionOnDrag={false}
      proOptions={{ hideAttribution: true }}
      onNodeClick={(_e, node) => onSelect(node.id as WarRoomNodeId)}
      onPaneClick={() => onSelect(null)}
    >
      <Background color="hsl(var(--border) / 0.6)" gap={24} size={1} />
      {/* bottom-left keeps the control clear of the header row and the drawer */}
      <Panel position="bottom-left" className="m-2">
        <button
          type="button"
          onClick={resetView}
          title="Reset view"
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card/95 px-2.5 py-1.5 text-[11px] font-medium text-foreground shadow-sm transition-colors hover:bg-muted"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Reset view
        </button>
      </Panel>
    </ReactFlow>
  );
}

/* ---------------------------------- page ----------------------------------- */

export function WarRoomClient() {
  const [snapshot, setSnapshot] = useState<WarRoomSnapshot | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [fetchFailed, setFetchFailed] = useState(false);
  const [selected, setSelected] = useState<WarRoomNodeId | null>(null);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await fetch("/api/warroom", { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as WarRoomSnapshot;
      setSnapshot(data);
      setUpdatedAt(Date.now());
      setFetchFailed(false);
    } catch {
      setFetchFailed(true);
    } finally {
      inFlight.current = false;
    }
  }, []);

  usePoll(refresh, { intervalMs: POLL_MS });

  // Quiet 1s tick so "updated Xs ago" stays honest between polls.
  const [, setTick] = useState(0);
  usePoll(() => setTick((t) => t + 1), { intervalMs: 1000, immediate: false });

  const ageSec = updatedAt == null ? null : Math.max(0, Math.round((Date.now() - updatedAt) / 1000));
  const updatedText =
    ageSec == null
      ? fetchFailed
        ? "aggregate unreachable"
        : "connecting…"
      : `updated ${ageSec}s ago${fetchFailed ? " · retrying" : ""}`;

  return (
    <div className="space-y-3">
      {/* Motion for live edges only — globals.css untouched (in-flight work). */}
      <style>{`
        @keyframes warroom-dash { to { stroke-dashoffset: -24; } }
        .warroom-edge-active { animation: warroom-dash 1.4s linear infinite; }
        @media (prefers-reduced-motion: reduce) {
          .warroom-edge-active { animation: none; }
        }
      `}</style>

      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className="text-lg font-semibold text-foreground">War Room</h1>
        <span className="text-xs tabular-nums text-muted-foreground">
          {snapshot?.chainId != null ? `chain ${snapshot.chainId}` : "chain —"}
        </span>
        <span className="ml-auto text-[11px] tabular-nums text-muted-foreground" suppressHydrationWarning>
          {updatedText}
        </span>
      </div>

      <div className="relative h-[calc(100vh-7.5rem)] min-h-[460px] overflow-hidden rounded-lg border border-border bg-background/60">
        <ReactFlowProvider>
          <WarRoomCanvas snapshot={snapshot} selected={selected} onSelect={setSelected} />
          {selected && (
            <DetailDrawer snapshot={snapshot} nodeId={selected} onClose={() => setSelected(null)} />
          )}
        </ReactFlowProvider>
      </div>
    </div>
  );
}
