/**
 * Health derivation for the War Room map: turns the redacted snapshot into a
 * per-node status used for card/edge tinting. Pure functions — safe to import
 * from the client component and unit-tested directly.
 *
 * Lag thresholds mirror the backend's own MetricsService alerting (warn when
 * more than 100 blocks behind, critical past 5000) so the map never disagrees
 * with the ops dashboard about what "lagging" means.
 */

import type { WarRoomAlert, WarRoomAlertComponent, WarRoomSnapshot } from "./types";

export type NodeStatus = "ok" | "warn" | "alert" | "down" | "standby";

export type WarRoomNodeId =
  | "rpc"
  | "archive"
  | "indexer"
  | "explorer"
  | "postgres"
  | "sqlite"
  | "redis"
  | "api"
  | "web"
  | "browser";

export const LAG_WARN_BLOCKS = 100;
export const LAG_ALERT_BLOCKS = 5000;

/** RPC budget share (actual, %) that earns a warning tint. */
export const RPC_BUDGET_WARN_PERCENT = 80;

/** Which map node each backend alert component belongs to. */
const ALERT_NODE: Record<WarRoomAlertComponent, WarRoomNodeId> = {
  indexer: "indexer",
  backfill: "indexer",
  process: "indexer",
  data: "indexer",
  monitor: "indexer",
  rpc: "rpc",
  api: "api",
  swap: "web",
  traffic: "web",
  explorer: "explorer",
  other: "indexer",
};

export function alertsForNode(snapshot: WarRoomSnapshot, nodeId: WarRoomNodeId): WarRoomAlert[] {
  return snapshot.alerts.filter((a) => ALERT_NODE[a.component] === nodeId);
}

function worstLevel(alerts: WarRoomAlert[]): "critical" | "warn" | null {
  if (alerts.some((a) => a.level === "critical")) return "critical";
  if (alerts.some((a) => a.level === "warn")) return "warn";
  return null;
}

function lagStatus(lag: number | null): NodeStatus {
  if (lag == null) return "ok";
  if (lag > LAG_ALERT_BLOCKS) return "alert";
  if (lag > LAG_WARN_BLOCKS) return "warn";
  return "ok";
}

function merge(...statuses: NodeStatus[]): NodeStatus {
  if (statuses.includes("alert")) return "alert";
  if (statuses.includes("warn")) return "warn";
  return "ok";
}

function fromAlerts(level: "critical" | "warn" | null): NodeStatus {
  return level === "critical" ? "alert" : level === "warn" ? "warn" : "ok";
}

/** Derive one node's status from real signals only. */
export function nodeStatus(snapshot: WarRoomSnapshot, nodeId: WarRoomNodeId): NodeStatus {
  switch (nodeId) {
    case "indexer": {
      if (!snapshot.indexer.reachable) return "down";
      return merge(
        lagStatus(snapshot.indexer.blocksBehind),
        fromAlerts(worstLevel(alertsForNode(snapshot, "indexer"))),
      );
    }
    case "explorer": {
      if (!snapshot.explorer.reachable) return "down";
      return merge(
        lagStatus(snapshot.explorer.lag),
        fromAlerts(worstLevel(alertsForNode(snapshot, "explorer"))),
      );
    }
    case "rpc": {
      if (!snapshot.rpc.reachable) return "down";
      const budget = snapshot.rpc.budgetUsedActualPercent;
      const budgetStatus: NodeStatus =
        budget != null && budget >= 100
          ? "alert"
          : budget != null && budget >= RPC_BUDGET_WARN_PERCENT
            ? "warn"
            : "ok";
      const rateLimited: NodeStatus = (snapshot.rpc.rateLimitHits ?? 0) > 0 ? "warn" : "ok";
      return merge(budgetStatus, rateLimited, fromAlerts(worstLevel(alertsForNode(snapshot, "rpc"))));
    }
    case "archive":
      return snapshot.rpc.provider === "self-hosted-node" ? "ok" : "standby";
    case "postgres":
    case "sqlite":
      return snapshot.stores.reachable ? "ok" : "down";
    case "api": {
      if (!snapshot.api.reachable) return "down";
      return fromAlerts(worstLevel(alertsForNode(snapshot, "api")));
    }
    case "web": {
      const pressure = snapshot.web.pressure;
      const pressureStatus: NodeStatus =
        pressure === "critical" ? "alert" : pressure === "high" ? "warn" : "ok";
      return merge(pressureStatus, fromAlerts(worstLevel(alertsForNode(snapshot, "web"))));
    }
    case "redis":
    case "browser":
      return "ok";
  }
}

/** Honest one-word status label rendered next to each card title. */
export function statusLabel(status: NodeStatus): string {
  switch (status) {
    case "ok":
      return "nominal";
    case "warn":
      return "degraded";
    case "alert":
      return "critical";
    case "down":
      return "unreachable";
    case "standby":
      return "standing by";
  }
}
