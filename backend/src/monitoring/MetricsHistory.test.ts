import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../database";
import type { MonitorConfig } from "../types";
import { NoopLogger } from "../test/kit";
import { MetricsHistory } from "./MetricsHistory";
import type { MetricsService } from "./MetricsService";
import type { MetricsSnapshot } from "./types";

/** The metrics_history shape before the chain-state columns (what every live file has today). */
const OLD_TABLE = `
  CREATE TABLE metrics_history (
    ts                        INTEGER PRIMARY KEY,
    health_score              REAL NOT NULL,
    cpu_percent               REAL NOT NULL,
    rss_bytes                 INTEGER NOT NULL,
    loop_p99_ms               REAL NOT NULL,
    rpc_per_min               REAL NOT NULL,
    api_per_min               REAL NOT NULL,
    swaps_per_min             REAL NOT NULL,
    blocks_per_min            REAL NOT NULL,
    db_bytes                  INTEGER NOT NULL,
    blocks_behind             INTEGER,
    swap_attempts_per_min     REAL NOT NULL DEFAULT 0,
    swap_failures_per_min     REAL NOT NULL DEFAULT 0,
    swap_rate_limited_per_min REAL NOT NULL DEFAULT 0,
    traffic_req_per_min       REAL NOT NULL DEFAULT 0,
    traffic_err_per_min       REAL NOT NULL DEFAULT 0,
    traffic_unique_ips_per_min REAL NOT NULL DEFAULT 0,
    traffic_top_ip_share      REAL NOT NULL DEFAULT 0,
    treasury_total_usd        REAL,
    treasury_native_usd       REAL,
    treasury_nest_usd         REAL
  );
`;

const NOW = Date.now();

/** The slice of a snapshot record() reads, with the 2026-09-30 chain numbers. */
function snapshot(ts: number): MetricsSnapshot {
  return {
    timestamp: ts,
    health: { score: 60 },
    process: { cpuPercent: 50, memory: { rssBytes: 1_048_576 }, eventLoopDelayMs: { p99: 12 } },
    rpc: { callsPerMin: 1_053 },
    api: { requestsPerMin: 0 },
    ingestion: { swapsPerMin: 1_186, blocksPerMin: 250, liveBlocksPerMin: 0, replayBlocksPerMin: 250.5 },
    storage: { databaseBytes: 2_097_152 },
    indexer: { blocksBehind: 0, lastProcessedBlock: 76_875_262 },
    explorer: { indexedBlock: 76_884_269 },
    swapOps: { rates: { attemptsPerMin: 0, failuresPerMin: 0, rateLimitedPerMin: 0 } },
    trafficOps: { rates: { requestsPerMin: 0, errorsPerMin: 0, uniqueIpsPerMin: 0 }, topIpSharePercent: 0 },
    treasury: { totalUsd: null, native: { valueUsd: null }, nest: { valueUsd: null } },
    chain: {
      node: { executedHead: 71_981_746, consensusTip: 76_900_006, headAgeSec: 495_378.4, behindTip: 4_918_260 },
      gaps: { dex: { pendingBlocks: 8_444_395 }, explorer: { pendingBlocks: 5_010_981 } },
    },
  } as unknown as MetricsSnapshot;
}

interface RecordSeam {
  record(): Promise<void>;
}

function history(db: Database, snap: () => MetricsSnapshot): MetricsHistory {
  const svc = { snapshot: () => Promise.resolve(snap()) } as unknown as MetricsService;
  return new MetricsHistory(db, svc, { enabled: true } as MonitorConfig, new NoopLogger());
}

describe("MetricsHistory chain-state columns", () => {
  const dirs: string[] = [];
  const open: Database[] = [];
  afterEach(() => {
    for (const d of open.splice(0)) d.db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function oldFile(): string {
    const dir = mkdtempSync(join(tmpdir(), "nest-mh-"));
    dirs.push(dir);
    const path = join(dir, "nest.db");
    const raw = new BetterSqlite3(path);
    raw.exec(OLD_TABLE);
    raw
      .prepare(
        `INSERT INTO metrics_history (ts, health_score, cpu_percent, rss_bytes, loop_p99_ms, rpc_per_min,
           api_per_min, swaps_per_min, blocks_per_min, db_bytes, blocks_behind)
         VALUES (@ts, 100, 1, 1, 1, 1, 1, 1, 1, 1, 40)`,
      )
      .run({ ts: NOW - 60_000 });
    raw.close();
    return path;
  }

  it("roundtrips the ten columns on a fresh table, and serves the static windows", async () => {
    const db = new Database(":memory:", new NoopLogger());
    open.push(db);
    const h = history(db, () => snapshot(NOW));
    await (h as unknown as RecordSeam).record();
    const res = h.query(1);
    expect(res.points).toHaveLength(1);
    expect(res.points[0]).toMatchObject({
      nodeExecHead: 71_981_746,
      chainTip: 76_900_006,
      headAgeSec: 495_378,
      dexWatermark: 76_875_262,
      explorerWatermark: 76_884_269,
      behindTip: 4_918_260,
      gapPendingBlocks: 8_444_395,
      explorerGapBlocks: 5_010_981,
      liveBlocksPerMin: 0,
      replayBlocksPerMin: 250.5,
    });
    expect(res.windows.map((w) => `${w.id} ${w.fromUtc}-${w.toUtc}`)).toEqual([
      "host-snapshot 07:00-07:50",
      "pg-dump 00:30-05:45",
    ]);
  });

  it("adds the columns to a pre-existing table on a migrating open; old rows read null", async () => {
    const path = oldFile();
    const db = new Database(path, new NoopLogger());
    open.push(db);
    const h = history(db, () => snapshot(NOW));
    await (h as unknown as RecordSeam).record();
    const [old, fresh] = h.query(1).points;
    expect(old).toMatchObject({ blocksBehind: 40, nodeExecHead: null, gapPendingBlocks: null, liveBlocksPerMin: null });
    expect(fresh).toMatchObject({ nodeExecHead: 71_981_746, gapPendingBlocks: 8_444_395 });
  });

  it("still constructs and records on a NON-migrating open of an old table (explorer / api roles)", async () => {
    const path = oldFile();
    const db = new Database(path, new NoopLogger(), { migrate: false });
    open.push(db);
    const h = history(db, () => snapshot(NOW));
    await (h as unknown as RecordSeam).record();
    const points = h.query(1).points;
    expect(points).toHaveLength(2);
    expect(points[1]).toMatchObject({ healthScore: 60, nodeExecHead: null, replayBlocksPerMin: null });
  });

  it("writes nulls, never throws, for a snapshot without a chain block", async () => {
    const db = new Database(":memory:", new NoopLogger());
    open.push(db);
    const h = history(db, () => ({ ...snapshot(NOW), chain: undefined }));
    await (h as unknown as RecordSeam).record();
    expect(h.query(1).points[0]).toMatchObject({
      nodeExecHead: null,
      chainTip: null,
      gapPendingBlocks: null,
      dexWatermark: 76_875_262,
    });
  });
});
