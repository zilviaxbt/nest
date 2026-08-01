"use client";

import { X } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  alertsForNode,
  nodeStatus,
  statusLabel,
  type NodeStatus,
  type WarRoomNodeId,
} from "@/lib/warroom/health";
import type { WarRoomBackfillTask, WarRoomSnapshot } from "@/lib/warroom/types";
import { DASH, fmtBytes, fmtDuration, fmtInt, fmtMs, fmtPct, fmtRate, fmtUsd } from "./format";

const NODE_TITLES: Record<WarRoomNodeId, string> = {
  rpc: "Hosted RPC",
  archive: "Nitro archive node",
  indexer: "Indexer role",
  explorer: "Explorer role",
  postgres: "Postgres · nest-pg",
  sqlite: "SQLite · DEX meta",
  redis: "Redis · nest-redis",
  api: "REST API :4000",
  web: "Web app",
  browser: "Browser",
};

const STATUS_TEXT: Record<NodeStatus, string> = {
  ok: "text-muted-foreground",
  warn: "text-amber-400",
  alert: "text-destructive",
  down: "text-muted-foreground",
  standby: "text-muted-foreground",
};

function Row({ label, value, tone }: { label: string; value: string; tone?: "warn" | "alert" }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span
        className={cn(
          "tabular-nums text-foreground",
          tone === "warn" && "text-amber-400",
          tone === "alert" && "text-destructive",
        )}
      >
        {value}
      </span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h3 className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{title}</h3>
      {children}
    </div>
  );
}

const BAR_FILL: Record<WarRoomBackfillTask["status"], string> = {
  running: "bg-primary/80",
  complete: "bg-muted-foreground/40",
  pending: "bg-muted-foreground/25",
  skipped: "bg-muted-foreground/25",
  failed: "bg-destructive/70",
};

function TaskBar({ task }: { task: WarRoomBackfillTask }) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="truncate text-foreground">{task.label}</span>
        <span
          className={cn(
            "shrink-0 tabular-nums",
            task.status === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {task.progressPercent != null ? `${task.progressPercent.toFixed(1)}%` : task.status}
        </span>
      </div>
      {task.progressPercent != null && (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn("h-full rounded-full", BAR_FILL[task.status])}
            style={{ width: `${task.progressPercent}%` }}
          />
        </div>
      )}
      <div className="flex items-baseline justify-between gap-2 text-[10px] text-muted-foreground">
        <span className="truncate">{task.detail ?? task.status}</span>
        {task.etaSec != null && <span className="shrink-0 tabular-nums">eta {fmtDuration(task.etaSec)}</span>}
      </div>
    </div>
  );
}

function AlertList({ snapshot, nodeId }: { snapshot: WarRoomSnapshot; nodeId: WarRoomNodeId }) {
  const alerts = alertsForNode(snapshot, nodeId);
  if (alerts.length === 0) return null;
  return (
    <Section title="Alerts">
      <ul className="space-y-1">
        {alerts.map((a, i) => (
          <li
            key={`${a.component}-${i}`}
            className={cn(
              "text-[11px] leading-snug",
              a.level === "critical"
                ? "text-destructive"
                : a.level === "warn"
                  ? "text-amber-400"
                  : "text-muted-foreground",
            )}
          >
            {a.message || a.component}
          </li>
        ))}
      </ul>
    </Section>
  );
}

function TableCounts({ title, tables }: { title: string; tables: { table: string; rows: number }[] }) {
  return (
    <Section title={title}>
      {tables.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">No counts reported.</p>
      ) : (
        <div className="space-y-1">
          {tables.map((t) => (
            <Row key={t.table} label={t.table} value={fmtInt(t.rows)} />
          ))}
        </div>
      )}
    </Section>
  );
}

function NodeDetail({ snapshot, nodeId }: { snapshot: WarRoomSnapshot; nodeId: WarRoomNodeId }) {
  switch (nodeId) {
    case "indexer": {
      const ix = snapshot.indexer;
      return (
        <>
          <Section title="Live tail">
            <div className="space-y-1">
              <Row label="Chain head" value={fmtInt(ix.chainHead)} />
              <Row label="Processed" value={fmtInt(ix.lastProcessedBlock)} />
              <Row
                label="Blocks behind"
                value={fmtInt(ix.blocksBehind)}
                tone={
                  ix.blocksBehind != null && ix.blocksBehind > 5000
                    ? "alert"
                    : ix.blocksBehind != null && ix.blocksBehind > 100
                      ? "warn"
                      : undefined
                }
              />
              <Row label="Blocks / min" value={fmtRate(ix.blocksPerMin)} />
              <Row label="Swaps / min" value={fmtRate(ix.swapsPerMin)} />
            </div>
          </Section>
          <Section title="Process">
            <div className="space-y-1">
              <Row label="Uptime" value={fmtDuration(ix.uptimeSec)} />
              <Row label="CPU" value={ix.processCpuPercent == null ? DASH : fmtPct(ix.processCpuPercent)} />
              <Row label="Memory (RSS)" value={fmtBytes(ix.processRssBytes)} />
            </div>
          </Section>
          <Section
            title={`Backfill campaigns${ix.backfillActive != null ? ` · ${ix.backfillActive} active` : ""}`}
          >
            {ix.backfillTasks.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">
                {snapshot.monitorReachable ? "No campaigns reported." : "Monitor unreachable — no campaign data."}
              </p>
            ) : (
              <div className="space-y-3">
                {ix.backfillTasks.map((t) => (
                  <TaskBar key={t.id} task={t} />
                ))}
              </div>
            )}
          </Section>
          <AlertList snapshot={snapshot} nodeId={nodeId} />
        </>
      );
    }
    case "rpc": {
      const rpc = snapshot.rpc;
      const ops = [...rpc.byOp].sort((a, b) => b.count - a.count);
      return (
        <>
          <Section title="Endpoint">
            <div className="space-y-1">
              <Row
                label="Provider"
                value={
                  rpc.provider == null
                    ? DASH
                    : rpc.provider === "self-hosted-node"
                      ? "self-hosted node"
                      : "hosted endpoint"
                }
              />
              <Row label="Monthly cap" value={rpc.monthlyCapped ? "capped" : "uncapped"} />
              <Row
                label="Budget used"
                value={fmtPct(rpc.budgetUsedActualPercent)}
                tone={
                  rpc.budgetUsedActualPercent != null && rpc.budgetUsedActualPercent >= 100
                    ? "alert"
                    : rpc.budgetUsedActualPercent != null && rpc.budgetUsedActualPercent >= 80
                      ? "warn"
                      : undefined
                }
              />
              <Row label="Projected 30d" value={fmtPct(rpc.projected30dPercent)} />
            </div>
          </Section>
          <Section title="Calls">
            <div className="space-y-1">
              <Row label="Calls / min" value={fmtRate(rpc.callsPerMin)} />
              <Row label="Avg latency" value={fmtMs(rpc.avgMs)} />
              <Row label="Total calls" value={fmtInt(rpc.totalCalls)} />
              <Row
                label="Errors"
                value={fmtInt(rpc.totalErrors)}
                tone={(rpc.totalErrors ?? 0) > 0 ? "warn" : undefined}
              />
              <Row
                label="Rate-limit hits"
                value={fmtInt(rpc.rateLimitHits)}
                tone={(rpc.rateLimitHits ?? 0) > 0 ? "warn" : undefined}
              />
            </div>
          </Section>
          <Section title="Per operation">
            {ops.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">No per-op stats.</p>
            ) : (
              <div className="space-y-1">
                <div className="grid grid-cols-[1fr_auto_auto_auto] gap-x-3 text-[10px] uppercase tracking-wider text-muted-foreground">
                  <span>op</span>
                  <span className="text-right">calls</span>
                  <span className="text-right">err</span>
                  <span className="text-right">avg</span>
                </div>
                {ops.map((op) => (
                  <div
                    key={op.label}
                    className="grid grid-cols-[1fr_auto_auto_auto] gap-x-3 text-[11px] tabular-nums"
                  >
                    <span className="truncate text-foreground">{op.label}</span>
                    <span className="text-right text-muted-foreground">{fmtInt(op.count)}</span>
                    <span
                      className={cn("text-right", op.errors > 0 ? "text-amber-400" : "text-muted-foreground")}
                    >
                      {fmtInt(op.errors)}
                    </span>
                    <span className="text-right text-muted-foreground">{fmtMs(op.avgMs)}</span>
                  </div>
                ))}
              </div>
            )}
          </Section>
          <AlertList snapshot={snapshot} nodeId={nodeId} />
        </>
      );
    }
    case "archive": {
      const live = snapshot.rpc.provider === "self-hosted-node";
      return (
        <Section title="Status">
          <div className="space-y-1">
            <Row label="Endpoint" value="loopback :8547" />
            <Row label="State" value={live ? "serving the backend" : "standing by"} />
          </div>
          <p className="pt-1 text-[11px] leading-relaxed text-muted-foreground">
            Self-hosted Nitro archive node, syncing off-site on another machine. This slot flips live
            the moment the backend&apos;s RPC config reports loopback:8547 — until then the hosted
            endpoint carries the load.
          </p>
        </Section>
      );
    }
    case "explorer": {
      const ex = snapshot.explorer;
      const flags = Object.entries(ex.flags);
      return (
        <>
          <Section title="Core indexer">
            <div className="space-y-1">
              <Row label="Chain head" value={fmtInt(ex.chainHead)} />
              <Row label="Indexed" value={fmtInt(ex.indexedBlock)} />
              <Row
                label="Lag"
                value={fmtInt(ex.lag)}
                tone={
                  ex.lag != null && ex.lag > 5000 ? "alert" : ex.lag != null && ex.lag > 100 ? "warn" : undefined
                }
              />
              <Row label="Blocks / min" value={fmtRate(ex.blocksPerMin)} />
            </div>
          </Section>
          <Section title="Holdings">
            <div className="space-y-1">
              <Row label="Blocks" value={fmtInt(ex.blockCount)} />
              <Row label="Transactions" value={fmtInt(ex.transactionCount)} />
              <Row
                label="Receipts missing"
                value={fmtInt(ex.receiptsMissing)}
                tone={(ex.receiptsMissing ?? 0) > 0 ? "warn" : undefined}
              />
              <Row label="Relationships behind" value={fmtInt(ex.relationshipsBehind)} />
              <Row label="History backfill" value={fmtPct(ex.historyProgressPercent)} />
            </div>
          </Section>
          {flags.length > 0 && (
            <Section title="Flags">
              <div className="space-y-1">
                {flags.map(([k, v]) => (
                  <Row key={k} label={k} value={v ? "on" : "off"} />
                ))}
              </div>
            </Section>
          )}
          <AlertList snapshot={snapshot} nodeId={nodeId} />
        </>
      );
    }
    case "postgres":
      return (
        <>
          <Section title="Backends">
            <div className="space-y-1">
              <Row label="DEX tables" value={snapshot.stores.dexBackend ?? DASH} />
              <Row label="Explorer tables" value={snapshot.stores.explorerBackend ?? DASH} />
            </div>
          </Section>
          <TableCounts title="DEX tables" tables={snapshot.stores.dexTables} />
          <TableCounts title="Explorer tables" tables={snapshot.stores.explorerTables} />
        </>
      );
    case "sqlite":
      return (
        <Section title="DEX meta remnant">
          <div className="space-y-1">
            <Row label="On disk" value={fmtBytes(snapshot.stores.sqliteBytes)} />
          </div>
          <p className="pt-1 text-[11px] leading-relaxed text-muted-foreground">
            Holds the indexer&apos;s watermarks and DEX meta — the last SQLite remnant while the row
            data lives in Postgres.
          </p>
        </Section>
      );
    case "redis":
      return (
        <Section title="Role">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Shared cache and rate-limit buckets for the web tier, plus the Redis-backed social
            stores (profiles, chat). No telemetry is collected from Redis itself — health shows
            up indirectly as web-tier pressure.
          </p>
        </Section>
      );
    case "api": {
      const api = snapshot.api;
      return (
        <>
          <Section title="Service">
            <div className="space-y-1">
              <Row label="Uptime" value={fmtDuration(api.uptimeSec)} />
              <Row label="Requests / min" value={fmtRate(api.requestsPerMin)} />
              <Row label="Avg latency" value={fmtMs(api.avgLatencyMs)} />
              <Row label="Total requests" value={fmtInt(api.totalRequests)} />
              <Row
                label="5xx errors"
                value={fmtInt(api.totalErrors)}
                tone={(api.totalErrors ?? 0) > 0 ? "warn" : undefined}
              />
            </div>
          </Section>
          <Section title="Serving">
            <div className="space-y-1">
              <Row label="Tokens" value={fmtInt(api.tokens)} />
              <Row label="Pairs" value={fmtInt(api.pairs)} />
              <Row label="Swaps" value={fmtInt(api.swaps)} />
              <Row label="Native USD" value={fmtUsd(api.nativeUsd)} />
            </div>
          </Section>
          <AlertList snapshot={snapshot} nodeId={nodeId} />
        </>
      );
    }
    case "web": {
      const web = snapshot.web;
      return (
        <>
          <Section title="Traffic">
            <div className="space-y-1">
              <Row label="Requests / min" value={fmtRate(web.trafficPerMin)} />
              <Row
                label="Error rate"
                value={fmtPct(web.errorRatePercent)}
                tone={web.errorRatePercent != null && web.errorRatePercent > 5 ? "warn" : undefined}
              />
              <Row
                label="Pressure"
                value={web.pressure ?? DASH}
                tone={web.pressure === "critical" ? "alert" : web.pressure === "high" ? "warn" : undefined}
              />
            </div>
          </Section>
          <Section title="Role">
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Next.js app (:3000) — BFF routes over the REST API, SSR pages, and the JSON/Redis
              social stores (profiles, chat, DMs, friends).
            </p>
          </Section>
          <AlertList snapshot={snapshot} nodeId={nodeId} />
        </>
      );
    }
    case "browser":
      return (
        <Section title="Role">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            The audience. Everything left of here is what it takes to paint one chart.
          </p>
        </Section>
      );
  }
}

export function DetailDrawer({
  snapshot,
  nodeId,
  onClose,
}: {
  snapshot: WarRoomSnapshot | null;
  nodeId: WarRoomNodeId;
  onClose: () => void;
}) {
  const status = snapshot ? nodeStatus(snapshot, nodeId) : null;
  return (
    <aside className="absolute inset-y-0 right-0 z-20 w-[320px] overflow-y-auto border-l border-border bg-card/95 p-4 backdrop-blur-sm">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-foreground">{NODE_TITLES[nodeId]}</h2>
          {status && <p className={cn("mt-0.5 text-[11px]", STATUS_TEXT[status])}>{statusLabel(status)}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Close"
          className="rounded-md border border-border p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {snapshot ? (
        <div className="space-y-4">
          <NodeDetail snapshot={snapshot} nodeId={nodeId} />
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">Waiting for the first snapshot…</p>
      )}
    </aside>
  );
}
