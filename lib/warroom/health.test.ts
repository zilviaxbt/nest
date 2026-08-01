import { describe, expect, it } from "vitest";

import { buildWarRoomSnapshot } from "./dto";
import { alertsForNode, nodeStatus, statusLabel } from "./health";
import type { WarRoomSnapshot } from "./types";

/** All-null base snapshot (everything down), then override per test. */
function snapshot(mutate?: (s: WarRoomSnapshot) => void): WarRoomSnapshot {
  const s = buildWarRoomSnapshot({
    monitor: null,
    stats: null,
    explorerHealth: null,
    apiHealth: null,
    now: 1,
  });
  mutate?.(s);
  return s;
}

describe("nodeStatus", () => {
  it("reports unreachable subsystems as down, honestly", () => {
    const s = snapshot();
    expect(nodeStatus(s, "indexer")).toBe("down");
    expect(nodeStatus(s, "explorer")).toBe("down");
    expect(nodeStatus(s, "rpc")).toBe("down");
    expect(nodeStatus(s, "postgres")).toBe("down");
    expect(nodeStatus(s, "api")).toBe("down");
    // The web/browser nodes are what served this page — never "down".
    expect(nodeStatus(s, "web")).toBe("ok");
    expect(nodeStatus(s, "browser")).toBe("ok");
  });

  it("mirrors the backend lag thresholds for the indexer (warn >100, alert >5000)", () => {
    const base = (behind: number | null) =>
      snapshot((s) => {
        s.indexer.reachable = true;
        s.indexer.blocksBehind = behind;
      });
    expect(nodeStatus(base(0), "indexer")).toBe("ok");
    expect(nodeStatus(base(100), "indexer")).toBe("ok");
    expect(nodeStatus(base(101), "indexer")).toBe("warn");
    expect(nodeStatus(base(5000), "indexer")).toBe("warn");
    expect(nodeStatus(base(5001), "indexer")).toBe("alert");
    expect(nodeStatus(base(null), "indexer")).toBe("ok");
  });

  it("applies the same lag thresholds to the explorer", () => {
    const base = (lag: number) =>
      snapshot((s) => {
        s.explorer.reachable = true;
        s.explorer.lag = lag;
      });
    expect(nodeStatus(base(50), "explorer")).toBe("ok");
    expect(nodeStatus(base(101), "explorer")).toBe("warn");
    expect(nodeStatus(base(9000), "explorer")).toBe("alert");
  });

  it("escalates the indexer on critical alerts routed to it", () => {
    const s = snapshot((st) => {
      st.indexer.reachable = true;
      st.indexer.blocksBehind = 0;
      st.alerts = [{ level: "critical", component: "process", message: "event loop stalled" }];
    });
    expect(nodeStatus(s, "indexer")).toBe("alert");
  });

  it("warns the RPC node on rate limiting and on budget pressure", () => {
    const limited = snapshot((s) => {
      s.rpc.reachable = true;
      s.rpc.rateLimitHits = 3;
    });
    expect(nodeStatus(limited, "rpc")).toBe("warn");

    const nearCap = snapshot((s) => {
      s.rpc.reachable = true;
      s.rpc.budgetUsedActualPercent = 85;
    });
    expect(nodeStatus(nearCap, "rpc")).toBe("warn");

    const overCap = snapshot((s) => {
      s.rpc.reachable = true;
      s.rpc.budgetUsedActualPercent = 104;
    });
    expect(nodeStatus(overCap, "rpc")).toBe("alert");
  });

  it("keeps the archive node on standby until the backend reports loopback:8547", () => {
    expect(nodeStatus(snapshot(), "archive")).toBe("standby");

    const live = snapshot((s) => {
      s.rpc.provider = "self-hosted-node";
    });
    expect(nodeStatus(live, "archive")).toBe("ok");
  });

  it("tints the web node from traffic pressure", () => {
    const high = snapshot((s) => {
      s.web.pressure = "high";
    });
    expect(nodeStatus(high, "web")).toBe("warn");

    const critical = snapshot((s) => {
      s.web.pressure = "critical";
    });
    expect(nodeStatus(critical, "web")).toBe("alert");
  });
});

describe("alertsForNode", () => {
  it("routes alerts to the node that owns the component", () => {
    const s = snapshot((st) => {
      st.alerts = [
        { level: "warn", component: "rpc", message: "429s" },
        { level: "info", component: "backfill", message: "catching up" },
        { level: "warn", component: "traffic", message: "flood" },
        { level: "warn", component: "other", message: "misc" },
      ];
    });
    expect(alertsForNode(s, "rpc").map((a) => a.message)).toEqual(["429s"]);
    expect(alertsForNode(s, "indexer").map((a) => a.message)).toEqual(["catching up", "misc"]);
    expect(alertsForNode(s, "web").map((a) => a.message)).toEqual(["flood"]);
    expect(alertsForNode(s, "api")).toEqual([]);
  });
});

describe("statusLabel", () => {
  it("covers every status with an honest word", () => {
    expect(statusLabel("ok")).toBe("nominal");
    expect(statusLabel("warn")).toBe("degraded");
    expect(statusLabel("alert")).toBe("critical");
    expect(statusLabel("down")).toBe("unreachable");
    expect(statusLabel("standby")).toBe("standing by");
  });
});
