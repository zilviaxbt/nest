import express, { type Express, type Request, type Response } from "express";
import type { Server } from "node:http";

import type { ILifecycle, ILogger } from "../interfaces";
import { secretsMatch } from "../shared/secretsMatch";
import type { MonitorConfig } from "../types";
import { DASHBOARD_HTML } from "./dashboard";
import type { DbLookup, DbLookupKind } from "./DbLookup";
import { DB_LOOKUP_HTML } from "./dbLookupPage";
import type { MetricsHistory } from "./MetricsHistory";
import type { MetricsService } from "./MetricsService";
import type { OpsNotifyStatus } from "./OpsNotifier";
import type { OpsSendResult } from "./opsNotifyTransport";
import { parseSqlSourceId, type SqlConsole } from "./SqlConsole";
import type { SwapOpsCollector } from "./SwapOpsCollector";
import type { TrafficOpsCollector } from "./TrafficOpsCollector";
import type { SwapOpsEventInput, TrafficEventInput } from "./types";
import { buildWarRoomPayload } from "./warroom";
import { WARROOM_HTML } from "./warroomPage";

const DB_LOOKUP_KINDS = new Set<DbLookupKind>(["all", "dex", "explorer"]);

/** Max events accepted in one ingest batch (protects memory + parse time). */
const MAX_INGEST_BATCH = 500;

/** Header the dashboard and the web app send the shared ops secret in. */
const OPS_TOKEN_HEADER = "x-nest-ops-token";

/**
 * Bind addresses that only this machine can reach. Mirrors the boot warning
 * in `config/env.ts` (non-loopback host without a token) — the two must agree
 * on what "loopback" means, or the warning and the 403 would disagree.
 */
export function isLoopbackHost(host: string): boolean {
  return ["127.0.0.1", "localhost", "::1"].includes(host);
}

/**
 * Why the dashboard's mutating controls are, or are not, usable right now.
 * Surfaced verbatim in `/controls.json` and in the 403 body, so the dashboard
 * can show the operator the exact fix instead of a bare "forbidden". The
 * not-editable sentence is the owner-ruling default copy (O1/O3, 2026-09-30).
 */
export interface ControlsEditability {
  readonly editable: boolean;
  readonly editableReason: string;
}

export function resolveControlsEditability(config: Pick<MonitorConfig, "host" | "ingestToken">): ControlsEditability {
  if (config.ingestToken) {
    return {
      editable: true,
      editableReason: "MONITOR_INGEST_TOKEN is set; controls accept writes carrying x-nest-ops-token.",
    };
  }
  if (isLoopbackHost(config.host)) {
    return {
      editable: true,
      editableReason: "Monitor is loopback-bound; controls are editable from this machine without a token.",
    };
  }
  return {
    editable: false,
    editableReason: "Set MONITOR_INGEST_TOKEN on the indexer box to edit here; env-only until then.",
  };
}

/**
 * Runtime control for the receipt backfill kill-switch surfaced on the dashboard.
 * Backed by the shared explorer-meta flag so the toggle (served from the indexer
 * process) reaches the enricher (in the explorer process). `available` is false
 * when the enricher isn't wired at all (explorer/core-indexer/backfill env off),
 * in which case the dashboard hides the control.
 */
export interface ReceiptBackfillControl {
  readonly available: boolean;
  isEnabled(): Promise<boolean>;
  setEnabled(enabled: boolean): Promise<void>;
}

/**
 * Runtime kill-switch for the explorer retention pruner — the same contract,
 * backed by its own explorer-meta flag (`explorer:prune_enabled`), so an
 * operator can pause a multi-hour drain without a restart.
 */
export type ExplorerPruneControl = ReceiptBackfillControl;

/**
 * Read-only status plus a test-page trigger for the ops-critical owner
 * notifier. `available` is false when the notifier is disabled or has no
 * deliverable destination, and the status never carries the webhook URL.
 */
export interface OpsNotifyControl {
  readonly available: boolean;
  status(): OpsNotifyStatus;
  sendTest(): Promise<OpsSendResult>;
}

/**
 * Runtime control for the self-tracked RPC usage counter. Lets the operator
 * align the displayed "current total" to the provider's own counter (which
 * includes calls made before self-tracking began) or reset the period. Backed
 * by a shared explorer-meta offset so it applies across all processes.
 */
export interface RpcUsageControl {
  readonly available: boolean;
  /** Current displayed total (summed per-role totals + operator offset). */
  currentTotal(): Promise<number>;
  /** Align the displayed total to `total` by setting the offset accordingly. */
  align(total: number): Promise<void>;
  /** Reset so the displayed total is 0 from now and restart the period clock. */
  reset(): Promise<void>;
}

/**
 * Serves the operations dashboard and its JSON feed on a SEPARATE port from the
 * public API.
 *
 * Two deliberate safety choices for someone who will later deploy this:
 *   1. It listens on its own port (default 9090), never the API/frontend port.
 *   2. It binds to `127.0.0.1` by default, so it is reachable only from the
 *      machine itself. On a server you'd view it via an SSH tunnel
 *      (`ssh -L 9090:localhost:9090 you@server`) rather than opening a firewall
 *      port. This means the dashboard — which exposes internal system detail —
 *      is never accidentally published to the internet.
 */
export class MonitoringServer implements ILifecycle {
  private readonly app: Express;
  private readonly logger: ILogger;
  private server: Server | undefined;

  /**
   * Whether the mutating `/controls/*` routes and the SQL console accept
   * requests at all. Fixed for the process lifetime: it depends only on the
   * bind host and the token.
   *
   * The rule (owner ruling O3, 2026-09-30): a control that can change runtime
   * behaviour — and, from the next PR on, store a paging credential — must sit
   * behind a token unless only this machine can reach the port. Without it, the
   * nodebox monitor (bound 0.0.0.0 on the WG segment, bridged from box B) would
   * let anything on that network flip the receipt backfill or the pruner, or
   * run SQL against the indexer's own pools. Metadata reads stay open;
   * `/ingest/*` is NOT gated by this (a missing token there is
   * the pre-existing boot warning, and gating it would blackhole warroom
   * traffic on a box that has not set the token yet).
   */
  private readonly editability: ControlsEditability;

  constructor(
    private readonly config: MonitorConfig,
    private readonly metrics: MetricsService,
    private readonly history: MetricsHistory,
    private readonly swapOps: SwapOpsCollector,
    private readonly trafficOps: TrafficOpsCollector,
    logger: ILogger,
    private readonly receiptBackfill?: ReceiptBackfillControl,
    private readonly rpcUsage?: RpcUsageControl,
    private readonly dbLookup?: DbLookup,
    private readonly sqlConsole?: SqlConsole,
    private readonly explorerPrune?: ExplorerPruneControl,
    private readonly opsNotify?: OpsNotifyControl,
  ) {
    this.logger = logger.child("monitor");
    this.editability = resolveControlsEditability(config);
    this.app = express();
    this.registerRoutes();
  }

  private registerRoutes(): void {
    this.app.get("/", (_req: Request, res: Response) => {
      res.type("html").send(DASHBOARD_HTML);
    });

    // Dedicated DB lookup / SQL explorer page (not buried in the ops dashboard).
    this.app.get("/db", (_req: Request, res: Response) => {
      res.type("html").send(DB_LOOKUP_HTML);
    });

    // War Room — the interactive system map (moved here from the public web
    // app; internal tools live on :9090). Same security posture as the rest of
    // the monitor: loopback bind / SSH tunnel. The JSON feed is shaped by
    // buildWarRoomPayload, which never forwards the raw (keyed) RPC endpoint.
    this.app.get("/warroom", (_req: Request, res: Response) => {
      res.type("html").send(WARROOM_HTML);
    });

    this.app.get("/warroom.json", (_req: Request, res: Response) => {
      // Defense in depth: the payload is credential-scrubbed, but ops JSON
      // still has no business in a browser's disk cache on direct navigation.
      res.set("Cache-Control", "no-store");
      this.metrics
        .snapshot()
        .then((snapshot) => res.json(buildWarRoomPayload(snapshot)))
        .catch((err: unknown) => {
          this.logger.error("Failed to build war room payload", {
            error: err instanceof Error ? err.message : String(err),
          });
          res.status(500).json({ error: "failed to build war room payload" });
        });
    });

    // Ingest events pushed from the public web app (separate process). JSON
    // parsing is scoped to these routes so read-only endpoints never accept a body.
    this.app.post(
      "/ingest/swap-events",
      express.json({ limit: "256kb" }),
      (req: Request, res: Response) => this.handleSwapIngest(req, res),
    );
    this.app.post(
      "/ingest/traffic-events",
      express.json({ limit: "512kb" }),
      (req: Request, res: Response) => this.handleTrafficIngest(req, res),
    );

    this.app.get("/metrics.json", (_req: Request, res: Response) => {
      this.metrics
        .snapshot()
        .then((snapshot) => res.json(snapshot))
        .catch((err: unknown) => {
          this.logger.error("Failed to build metrics snapshot", {
            error: err instanceof Error ? err.message : String(err),
          });
          res.status(500).json({ error: "failed to build metrics" });
        });
    });

    this.app.get("/metrics/history.json", (req: Request, res: Response) => {
      const raw = Number.parseFloat(String(req.query.hours ?? "6"));
      const hours = Number.isFinite(raw) ? raw : 6;
      res.json(this.history.query(hours));
    });

    this.app.get("/health", (_req: Request, res: Response) => {
      res.json({ status: "ok", uptime: process.uptime() });
    });

    // Runtime controls (receipt-backfill + explorer-prune kill-switches). Read is
    // open (loopback dashboard); the mutating POSTs reuse the ingest token check
    // AND require the controls to be editable (token set, or loopback bind).
    this.app.get("/controls.json", (_req: Request, res: Response) => {
      this.handleControlsRead(res);
    });
    this.app.post(
      "/controls/receipt-backfill",
      express.json({ limit: "8kb" }),
      (req: Request, res: Response) => this.handleReceiptBackfillToggle(req, res),
    );
    this.app.post(
      "/controls/explorer-prune",
      express.json({ limit: "8kb" }),
      (req: Request, res: Response) => this.handleExplorerPruneToggle(req, res),
    );
    this.app.post(
      "/controls/rpc-usage",
      express.json({ limit: "8kb" }),
      (req: Request, res: Response) => this.handleRpcUsageAdjust(req, res),
    );
    // Sends a TEST page through the ops notifier's destination — an operator
    // checking that the phone actually buzzes. No body; same auth as the toggles.
    this.app.post("/controls/ops-notify/test", (req: Request, res: Response) =>
      this.handleOpsNotifyTest(req, res),
    );

    // Curated DB entity lookup (tokens / pairs / explorer). Read-only; loopback
    // by default like the rest of the dashboard. Never accepts SQL.
    this.app.get("/db/search", (req: Request, res: Response) => {
      this.handleDbSearch(req, res);
    });

    // Redash-lite SQL explorer (read-only SELECT). Metadata GETs are open on
    // loopback; POST /db/sql sits behind the same editability gate as the
    // controls (token, or loopback bind) — see handleDbSql for why.
    this.app.get("/db/sources", (_req: Request, res: Response) => {
      this.handleDbSources(res);
    });
    this.app.get("/db/tables", (req: Request, res: Response) => {
      this.handleDbTables(req, res);
    });
    this.app.get("/db/schema", (req: Request, res: Response) => {
      this.handleDbSchema(req, res);
    });
    this.app.post(
      "/db/sql",
      express.json({ limit: "64kb" }),
      (req: Request, res: Response) => this.handleDbSql(req, res),
    );
  }

  private requireSqlConsole(res: Response): SqlConsole | null {
    const console = this.sqlConsole;
    if (!console) {
      res.status(503).json({ error: "sql console is not available in this process" });
      return null;
    }
    return console;
  }

  private handleDbSources(res: Response): void {
    const console = this.requireSqlConsole(res);
    if (!console) return;
    res.json({ sources: console.listSources() });
  }

  private handleDbTables(req: Request, res: Response): void {
    const console = this.requireSqlConsole(res);
    if (!console) return;
    const source = parseSqlSourceId(req.query.source ?? "sqlite");
    if (!source) {
      res.status(400).json({ error: "invalid source (sqlite | dex-pg | explorer-pg)" });
      return;
    }
    console
      .listTables(source)
      .then((tables) => res.json({ source, tables }))
      .catch((err: unknown) => {
        this.logger.error("Failed to list tables", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: err instanceof Error ? err.message : "failed to list tables" });
      });
  }

  private handleDbSchema(req: Request, res: Response): void {
    const console = this.requireSqlConsole(res);
    if (!console) return;
    const source = parseSqlSourceId(req.query.source ?? "sqlite");
    const table = String(req.query.table ?? "").trim();
    if (!source) {
      res.status(400).json({ error: "invalid source (sqlite | dex-pg | explorer-pg)" });
      return;
    }
    if (!table) {
      res.status(400).json({ error: "table is required" });
      return;
    }
    console
      .describeTable(source, table)
      .then((columns) => res.json({ source, table, columns }))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : "failed to describe table";
        const status = /invalid|unknown/i.test(msg) ? 400 : 500;
        if (status >= 500) {
          this.logger.error("Failed to describe table", { error: msg });
        }
        res.status(status).json({ error: msg });
      });
  }

  private handleDbSql(req: Request, res: Response): void {
    // Same gate as the toggles, not the ingest-only check: the console runs the
    // statement on the indexer's OWN pg pools with a keyword regex as the only
    // guard, so a "SELECT" can still terminate every other backend of the role
    // (pg_terminate_backend) or hold a pooled connection for the full
    // statement_timeout — a disruptive surface, not a read.
    if (!this.assertControlWrite(req, res)) return;
    const console = this.requireSqlConsole(res);
    if (!console) return;
    const body = req.body as { source?: unknown; sql?: unknown; limit?: unknown } | undefined;
    const source = parseSqlSourceId(body?.source ?? "sqlite");
    const sql = typeof body?.sql === "string" ? body.sql : "";
    if (!source) {
      res.status(400).json({ error: "invalid source (sqlite | dex-pg | explorer-pg)" });
      return;
    }
    if (!sql.trim()) {
      res.status(400).json({ error: "sql is required" });
      return;
    }
    if (sql.length > 20_000) {
      res.status(400).json({ error: "sql too long (max 20000)" });
      return;
    }
    console
      .query(source, sql, body?.limit)
      .then((result) => res.json(result))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : "query failed";
        const status = /not allowed|empty query|multiple statements|must start|invalid|unknown source|not configured|timed out/i.test(
          msg,
        )
          ? 400
          : 500;
        if (status >= 500) {
          this.logger.error("SQL console query failed", { error: msg });
        }
        res.status(status).json({ error: msg });
      });
  }

  private handleDbSearch(req: Request, res: Response): void {
    const lookup = this.dbLookup;
    if (!lookup) {
      res.status(503).json({ error: "db lookup is not available in this process" });
      return;
    }
    const q = String(req.query.q ?? "").trim();
    if (q.length > 200) {
      res.status(400).json({ error: "query too long (max 200)" });
      return;
    }
    const rawKind = String(req.query.kind ?? "all").toLowerCase();
    const kind: DbLookupKind = DB_LOOKUP_KINDS.has(rawKind as DbLookupKind)
      ? (rawKind as DbLookupKind)
      : "all";
    const rawLimit = Number.parseInt(String(req.query.limit ?? "20"), 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    lookup
      .search(q, limit, kind)
      .then((result) => res.json(result))
      .catch((err: unknown) => {
        this.logger.error("Failed DB lookup", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: "failed to search database" });
      });
  }

  private handleControlsRead(res: Response): void {
    const receipt = this.receiptBackfill;
    const usage = this.rpcUsage;
    const receiptRead = receipt?.available
      ? receipt.isEnabled().then((enabled) => ({ available: true, enabled }))
      : Promise.resolve({ available: false, enabled: false });
    const usageRead = usage?.available
      ? usage.currentTotal().then((total) => ({ available: true, total }))
      : Promise.resolve({ available: false, total: 0 });
    const prune = this.explorerPrune;
    const pruneRead = prune?.available
      ? prune.isEnabled().then((enabled) => ({ available: true, enabled }))
      : Promise.resolve({ available: false, enabled: false });
    const opsNotify: OpsNotifyStatus | { enabled: false } = this.opsNotify
      ? this.opsNotify.status()
      : { enabled: false };
    const { editable, editableReason } = this.editability;
    Promise.all([receiptRead, usageRead, pruneRead])
      .then(([receiptBackfill, rpcUsage, explorerPrune]) =>
        res.json({ receiptBackfill, rpcUsage, explorerPrune, opsNotify, editable, editableReason }),
      )
      .catch((err: unknown) => {
        this.logger.error("Failed to read controls", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: "failed to read controls" });
      });
  }

  private handleRpcUsageAdjust(req: Request, res: Response): void {
    if (!this.assertControlWrite(req, res)) return;
    const ctl = this.rpcUsage;
    if (!ctl || !ctl.available) {
      res.status(409).json({ error: "rpc usage tracking is not enabled in this deployment" });
      return;
    }
    const body = req.body as { total?: unknown; reset?: unknown } | undefined;
    let action: Promise<void>;
    if (body?.reset === true) {
      action = ctl.reset();
    } else if (typeof body?.total === "number" && Number.isFinite(body.total) && body.total >= 0) {
      action = ctl.align(Math.round(body.total));
    } else {
      res.status(400).json({ error: "expected { total: number >= 0 } or { reset: true }" });
      return;
    }
    action
      .then(() => ctl.currentTotal())
      .then((total) => {
        this.logger.info("RPC usage counter adjusted via dashboard", {
          reset: body?.reset === true,
          total,
        });
        res.json({ rpcUsage: { available: true, total } });
      })
      .catch((err: unknown) => {
        this.logger.error("Failed to adjust RPC usage counter", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: "failed to update control" });
      });
  }

  private handleReceiptBackfillToggle(req: Request, res: Response): void {
    if (!this.assertControlWrite(req, res)) return;
    const ctl = this.receiptBackfill;
    if (!ctl || !ctl.available) {
      res.status(409).json({ error: "receipt backfill is not enabled in this deployment" });
      return;
    }
    const body = req.body as { enabled?: unknown } | undefined;
    if (typeof body?.enabled !== "boolean") {
      res.status(400).json({ error: "expected { enabled: boolean }" });
      return;
    }
    const enabled = body.enabled;
    ctl
      .setEnabled(enabled)
      .then(() => {
        this.logger.info("Receipt backfill toggled via dashboard", { enabled });
        res.json({ receiptBackfill: { available: true, enabled }, enabled });
      })
      .catch((err: unknown) => {
        this.logger.error("Failed to set receipt-backfill control", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: "failed to update control" });
      });
  }

  private handleExplorerPruneToggle(req: Request, res: Response): void {
    if (!this.assertControlWrite(req, res)) return;
    const ctl = this.explorerPrune;
    if (!ctl || !ctl.available) {
      res.status(409).json({ error: "explorer pruning is not enabled in this deployment" });
      return;
    }
    const body = req.body as { enabled?: unknown } | undefined;
    if (typeof body?.enabled !== "boolean") {
      res.status(400).json({ error: "expected { enabled: boolean }" });
      return;
    }
    const enabled = body.enabled;
    ctl
      .setEnabled(enabled)
      .then(() => {
        this.logger.info("Explorer pruning toggled via dashboard", { enabled });
        res.json({ explorerPrune: { available: true, enabled }, enabled });
      })
      .catch((err: unknown) => {
        this.logger.error("Failed to set explorer-prune control", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: "failed to update control" });
      });
  }

  private handleOpsNotifyTest(req: Request, res: Response): void {
    if (!this.assertControlWrite(req, res)) return;
    const ctl = this.opsNotify;
    if (!ctl || !ctl.available) {
      res.status(409).json({ error: "ops notifications are not enabled in this deployment" });
      return;
    }
    ctl
      .sendTest()
      .then((result) => {
        if (result.ok) {
          this.logger.info("Ops test page sent via dashboard");
          res.json({ ok: true });
        } else {
          this.logger.warn("Ops test page failed", { status: result.status, detail: result.detail });
          res.status(502).json({ ok: false, detail: result.detail ?? "send failed" });
        }
      })
      .catch((err: unknown) => {
        this.logger.error("Failed to send ops test page", {
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ ok: false, detail: "failed to send test page" });
      });
  }

  /**
   * Token check shared by ingest and every mutating route. No token configured
   * ⇒ passes (the loopback / same-host deployment); otherwise the header must
   * match in constant time. A missing header is a plain 401 like a wrong one.
   */
  private assertIngestAuth(req: Request, res: Response): boolean {
    const token = this.config.ingestToken;
    if (!token) return true;
    const provided = req.get(OPS_TOKEN_HEADER);
    if (!provided || !secretsMatch(provided, token)) {
      res.status(401).json({ error: "unauthorized" });
      return false;
    }
    return true;
  }

  /**
   * Gate for every `/controls/*` write and for `POST /db/sql`: the token check
   * first (401 on a wrong one), then the editability rule (403 with the reason
   * when the monitor is reachable off-box and no token exists). Order matters
   * only for the body: when the controls are not editable there is no token, so
   * the 401 branch is unreachable and the caller always sees the 403 with its
   * fix sentence.
   */
  private assertControlWrite(req: Request, res: Response): boolean {
    if (!this.assertIngestAuth(req, res)) return false;
    if (!this.editability.editable) {
      res.status(403).json({ error: this.editability.editableReason });
      return false;
    }
    return true;
  }

  private parseEventBatch(req: Request, res: Response): unknown[] | null {
    const body = req.body as { events?: unknown } | undefined;
    const events = Array.isArray(body?.events) ? body.events : undefined;
    if (!events) {
      res.status(400).json({ error: "expected { events: [...] }" });
      return null;
    }
    if (events.length > MAX_INGEST_BATCH) {
      res.status(413).json({ error: `batch too large (max ${MAX_INGEST_BATCH})` });
      return null;
    }
    return events;
  }

  /** Accept a `{ events: [...] }` batch of sanitized swap events from the web app. */
  private handleSwapIngest(req: Request, res: Response): void {
    if (!this.assertIngestAuth(req, res)) return;
    const events = this.parseEventBatch(req, res);
    if (!events) return;
    const accepted = this.swapOps.ingest(events as SwapOpsEventInput[]);
    res.json({ accepted });
  }

  /** Accept website traffic events from Next.js middleware. */
  private handleTrafficIngest(req: Request, res: Response): void {
    if (!this.assertIngestAuth(req, res)) return;
    const events = this.parseEventBatch(req, res);
    if (!events) return;
    const accepted = this.trafficOps.ingest(events as TrafficEventInput[]);
    res.json({ accepted });
  }

  public async start(): Promise<void> {
    if (!this.config.enabled) {
      this.logger.info("Monitoring dashboard disabled (MONITOR_ENABLED=false)");
      return;
    }
    await new Promise<void>((resolve) => {
      this.server = this.app.listen(this.config.port, this.config.host, () => {
        this.logger.info("Monitoring dashboard listening", {
          url: `http://${this.config.host}:${this.config.port}`,
        });
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server?.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
    this.logger.info("Monitoring dashboard stopped");
  }
}
