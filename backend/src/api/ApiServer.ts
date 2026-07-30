import cors from "cors";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";

import type { IChainClient, ILifecycle, ILogger, IMetrics } from "../interfaces";
import type { LogoEnrichmentService } from "../services/LogoEnrichmentService";
import type { AppConfig } from "../types";
import type { AnalyticsService, PairDTO } from "./AnalyticsService";
import type { TrafficOpsCollector } from "../monitoring/TrafficOpsCollector";
import { truncateIp } from "../monitoring/TrafficOpsCollector";
import type { ExplorerService } from "../services/ExplorerService";
import type { AddressBackfiller } from "../indexers/core/AddressBackfiller";
import { createExplorerRouter } from "./explorerRoutes";

/**
 * REST API the frontend consumes. All data is served from our own database, so
 * the frontend never hits DexScreener/CoinGecko and never gets rate-limited.
 *
 * Endpoints (all under /api):
 *   GET /health
 *   GET /stats
 *   GET /tokens?limit
 *   GET /tokens/:address
 *   GET /tokens/:address/swaps?limit
 *   GET /tokens/:address/trades?limit
 *   POST /tokens/candle-closes  (body: { tokens: [{ address, spotUsd? }] })
 *   GET /trades?limit&sinceHours
 *   GET /pairs?limit&sort=volume|liquidity|recent
 *   GET /listed-tokens?limit&sort=volume|liquidity|mcap|recent
 *   GET /pairs/:address
 *   GET /pairs/:address/stats  (multi-window m5/h1/h6/h24: vol, txns, buys/sells, makers, price change)
 *   GET /pairs/:address/swaps?limit
 *   GET /pairs/:address/trades?limit
 *   GET /pairs/:address/candles?interval=1m|5m|15m|1h|4h|1d&limit
 *   GET /launches?limit
 *   GET /launchpad-status
 *   GET /trending?limit
 *   GET /gainers?limit
 *   GET /losers?limit
 *   GET /movers?limit          — gainers+losers from one pairs scan
 *   GET /search?q
 */
export class ApiServer implements ILifecycle {
  private readonly app: Express;
  private server: Server | undefined;
  private readonly logger: ILogger;
  /**
   * Short-TTL cache for GET /stats. Uncached, that endpoint did a live RPC
   * `getBlockNumber()` plus three `COUNT()` scans on every request — under
   * concurrent load that serialized the single event loop (measured p50 ~10s at
   * 100 connections). Caching collapses it to one refresh per TTL per worker.
   */
  private statsCache: { at: number; value: Record<string, unknown> } | null = null;
  private readonly statsCacheTtlMs = 3000;
  private statsRefreshing = false;

  constructor(
    private readonly config: AppConfig,
    private readonly analytics: AnalyticsService,
    private readonly logoEnrichment: LogoEnrichmentService,
    private readonly client: IChainClient,
    logger: ILogger,
    private readonly metrics?: IMetrics,
    private readonly trafficOps?: TrafficOpsCollector,
    private readonly explorer?: ExplorerService,
    private readonly addressBackfiller?: AddressBackfiller,
  ) {
    this.logger = logger.child("api");
    this.app = express();
    this.app.use(cors());
    this.app.use(express.json());
    if (this.metrics) this.app.use(this.metricsMiddleware());
    this.app.use(this.rateLimiter());
    this.registerRoutes();
  }

  /**
   * Fixed-window per-IP rate limiter (dependency-free). No-ops when
   * `apiRateLimitRpm <= 0`. Per-process state, so behind multiple workers the
   * effective cap is `rpm × workers`; enforce real distributed limits at the
   * reverse proxy. 429s are still recorded by the metrics middleware.
   */
  private rateLimiter() {
    const rpm = this.config.apiRateLimitRpm;
    const windowMs = 60_000;
    const buckets = new Map<string, { count: number; reset: number }>();
    if (rpm > 0) {
      // Sweep expired buckets so the map can't grow unbounded with unique IPs.
      const sweep = setInterval(() => {
        const now = Date.now();
        for (const [ip, b] of buckets) if (now >= b.reset) buckets.delete(ip);
      }, windowMs);
      sweep.unref?.();
    }
    return (req: Request, res: Response, next: NextFunction): void => {
      if (rpm <= 0) {
        next();
        return;
      }
      const ip = truncateIp(clientIp(req)) || "unknown";
      const now = Date.now();
      let b = buckets.get(ip);
      if (!b || now >= b.reset) {
        b = { count: 0, reset: now + windowMs };
        buckets.set(ip, b);
      }
      b.count += 1;
      if (b.count > rpm) {
        res.setHeader("Retry-After", String(Math.ceil((b.reset - now) / 1000)));
        res.status(429).json({ error: "rate_limited" });
        return;
      }
      next();
    };
  }

  /**
   * GET /stats payload. Never blocks the request on the chain RPC: when the cache
   * is stale it kicks off a single background refresh (deduped via
   * `statsRefreshing`) and immediately serves the last known value. Previously
   * this `await`ed `getBlockNumber()` inline — under a concurrent cold burst that
   * let 100 requests stampede a rate-limited RPC and each stall for 20s+.
   */
  private async statsPayload(): Promise<Record<string, unknown>> {
    const now = Date.now();
    const stale = !this.statsCache || now - this.statsCache.at >= this.statsCacheTtlMs;
    if (stale && !this.statsRefreshing) {
      this.statsRefreshing = true;
      // COUNT()s are cheap; the head is the only slow part, so fetch it off the
      // request path and fold it into the cache when it lands.
      const base = await this.analytics.stats();
      const prevHead = (this.statsCache?.value.chainHead as number | null) ?? null;
      this.client
        .getBlockNumber()
        .then((head) => {
          this.statsCache = {
            at: Date.now(),
            value: { ...base, chainHead: head, chainId: this.config.chainId ?? null },
          };
        })
        .catch(() => {
          this.statsCache = {
            at: Date.now(),
            value: { ...base, chainHead: prevHead, chainId: this.config.chainId ?? null },
          };
        })
        .finally(() => {
          this.statsRefreshing = false;
        });
    }
    if (this.statsCache) return this.statsCache.value;
    // Cold start, no head yet — return counts immediately; head fills in shortly.
    return { ...(await this.analytics.stats()), chainHead: null, chainId: this.config.chainId ?? null };
  }

  /**
   * Records one metric per request when it finishes. Uses the matched route
   * pattern (e.g. `/api/tokens/:address`) rather than the concrete URL so
   * per-token requests don't explode into thousands of distinct labels.
   */
  private metricsMiddleware() {
    return (req: Request, res: Response, next: NextFunction): void => {
      const startedAt = Date.now();
      res.on("finish", () => {
        const pattern = req.route?.path ?? "";
        const label = `${req.method} ${req.baseUrl}${pattern}` || `${req.method} ${req.path}`;
        const status = res.statusCode;
        const durationMs = Date.now() - startedAt;
        this.metrics?.recordApiRequest(label, status, durationMs);

        // Feed Nest Ops Traffic (volume, errors, top talkers) in-process.
        try {
          const kind =
            status === 429
              ? ("rate_limited" as const)
              : status >= 400
                ? ("error" as const)
                : ("hit" as const);
          this.trafficOps?.recordLocal({
            source: "nest-api",
            kind,
            method: req.method,
            path: label,
            status,
            durationMs,
            ip: truncateIp(clientIp(req)),
            uaClass: classifyUa(req.get("user-agent")),
            bytesIn: req.headers["content-length"]
              ? Number.parseInt(String(req.headers["content-length"]), 10) || undefined
              : undefined,
          });
        } catch {
          // never break API
        }
      });
      next();
    };
  }

  private registerRoutes(): void {
    const r = express.Router();

    r.get("/health", (_req, res) => res.json({ status: "ok", uptime: process.uptime() }));

    r.get(
      "/stats",
      this.wrap(async (_req, res) => {
        res.json(await this.statsPayload());
      }),
    );

    r.get(
      "/tokens",
      this.wrap(async (req, res) => {
        const tokens = await this.analytics.tokens(this.limit(req, 100, 1000));
        await this.refreshLogosFromDb(tokens);
        res.json(tokens);
      }),
    );

    // Batch lite token lookup — must be registered before `/tokens/:address`.
    r.get(
      "/tokens/lite",
      this.wrap(async (req, res) => {
        const raw = String(req.query.addresses ?? "");
        const addresses = raw
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        const tokens = await this.analytics.tokensLite(addresses);
        await this.refreshLogosFromDb(tokens);
        res.json(tokens);
      }),
    );

    r.get(
      "/tokens/:address",
      this.wrap(async (req, res) => {
        const lite = String(req.query.lite ?? "") === "1";
        const token = await this.analytics.token(String(req.params.address).toLowerCase(), {
          includePairList: !lite,
        });
        if (!token) return res.status(404).json({ error: "token not found" });
        await this.refreshLogosFromDb([token]);
        return res.json(token);
      }),
    );

    r.get(
      "/tokens/:address/swaps",
      this.wrap(async (req, res) => {
        res.json(
          await this.analytics.recentSwapsByToken(
            String(req.params.address).toLowerCase(),
            this.limit(req, 50, 500),
          ),
        );
      }),
    );

    r.get(
      "/tokens/:address/trades",
      this.wrap(async (req, res) => {
        res.json(
          await this.analytics.tradesByToken(
            String(req.params.address).toLowerCase(),
            this.limit(req, 50, 500),
          ),
        );
      }),
    );

    // Server-side token->candle-close resolution so the web app never opens the
    // backend SQLite file directly. Body: { tokens: [{ address, spotUsd? }] }.
    r.post(
      "/tokens/candle-closes",
      this.wrap(async (req, res) => {
        const body = (req.body ?? {}) as {
          tokens?: Array<{ address?: string; spotUsd?: number | null }>;
        };
        const inputs = Array.isArray(body.tokens)
          ? body.tokens
              .filter((t): t is { address: string; spotUsd?: number | null } =>
                Boolean(t) && typeof t.address === "string",
              )
              .slice(0, 16)
              .map((t) => ({ address: t.address, spotUsd: t.spotUsd ?? null }))
          : [];
        res.json(await this.analytics.tokenCandleCloses(inputs));
      }),
    );

    // Recent trades across all pairs (display-friendly, base/quote-resolved).
    // Optional sinceHours filters to a rolling window (used by Live Feed FLOW).
    r.get(
      "/trades",
      this.wrap(async (req, res) => {
        const limit = this.limit(req, 50, 5000);
        const sinceHoursRaw = Number.parseFloat(String(req.query.sinceHours ?? ""));
        const sinceTs =
          Number.isFinite(sinceHoursRaw) && sinceHoursRaw > 0
            ? Math.floor(Date.now() / 1000) - Math.floor(sinceHoursRaw * 3600)
            : undefined;
        res.json(await this.analytics.recentTrades(limit, sinceTs));
      }),
    );

    r.get(
      "/wallets/:address/trades",
      this.wrap(async (req, res) => {
        const beforeRaw = Number.parseInt(String(req.query.before ?? ""), 10);
        const beforeTs = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;
        res.json(
          await this.analytics.tradesByWallet(
            String(req.params.address).toLowerCase(),
            this.limit(req, 200, 1000),
            beforeTs,
          ),
        );
      }),
    );

    r.get(
      "/pairs",
      this.wrap(async (req, res) => {
        const sort = (String(req.query.sort ?? "volume") as "volume" | "liquidity" | "recent");
        const pairs = await this.analytics.pairs(this.limit(req, 100, 1000), sort);
        await this.refreshLogosOnPairs(pairs);
        res.json(pairs);
      }),
    );

    r.get(
      "/listed-tokens",
      this.wrap(async (req, res) => {
        const sort = String(req.query.sort ?? "volume") as "volume" | "liquidity" | "mcap" | "recent";
        // Logos are already on the token rows from the batch read — skip the
        // per-row logoEnrichment pass (it was N extra DB round-trips).
        const tokens = await this.analytics.listedTokens(this.limit(req, 100, 1000), sort);
        res.json(tokens);
      }),
    );

    r.get(
      "/pairs/:address",
      this.wrap(async (req, res) => {
        const pair = await this.analytics.pair(String(req.params.address).toLowerCase());
        if (!pair) return res.status(404).json({ error: "pair not found" });
        await this.refreshLogosOnPairs([pair]);
        return res.json(pair);
      }),
    );

    r.get(
      "/pairs/:address/swaps",
      this.wrap(async (req, res) => {
        res.json(
          await this.analytics.recentSwapsByPair(
            String(req.params.address).toLowerCase(),
            this.limit(req, 50, 500),
          ),
        );
      }),
    );

    r.get(
      "/pairs/:address/activity",
      this.wrap(async (req, res) => {
        const windowSec = Math.min(
          86400,
          Math.max(300, parseInt(String(req.query.windowSec ?? "86400"), 10) || 86400),
        );
        const activity = await this.analytics.pairActivity(
          String(req.params.address).toLowerCase(),
          windowSec,
        );
        if (!activity) {
          res.status(404).json({ error: "Pair not found" });
          return;
        }
        res.json(activity);
      }),
    );

    // DexScreener-shaped multi-window stats (m5/h1/h6/h24): volume, txns,
    // buy/sell split, unique makers, and price change — from the hot swap window.
    r.get(
      "/pairs/:address/stats",
      this.wrap(async (req, res) => {
        const stats = await this.analytics.pairStats(String(req.params.address).toLowerCase());
        if (!stats) {
          res.status(404).json({ error: "Pair not found" });
          return;
        }
        res.json(stats);
      }),
    );

    r.get(
      "/pairs/:address/trades",
      this.wrap(async (req, res) => {
        res.json(
          await this.analytics.tradesByPair(
            String(req.params.address).toLowerCase(),
            this.limit(req, 50, 500),
          ),
        );
      }),
    );

    r.get(
      "/pairs/:address/candles",
      this.wrap(async (req, res) => {
        const interval = String(req.query.interval ?? "1h");
        const fromRaw = Number.parseInt(String(req.query.from ?? ""), 10);
        const toRaw = Number.parseInt(String(req.query.to ?? ""), 10);
        const opts = {
          from: Number.isFinite(fromRaw) && fromRaw > 0 ? fromRaw : undefined,
          to: Number.isFinite(toRaw) && toRaw > 0 ? toRaw : undefined,
        };
        res.json(
          await this.analytics.candles(
            String(req.params.address).toLowerCase(),
            interval,
            this.limit(req, 200, 1000),
            opts,
          ),
        );
      }),
    );

    r.get(
      "/pairs/:address/top-traders",
      this.wrap(async (req, res) => {
        const sort = String(req.query.sort ?? "volume") === "net" ? "net" : "volume";
        res.json(
          await this.analytics.topTraders(
            String(req.params.address).toLowerCase(),
            this.limit(req, 50, 200),
            sort,
          ),
        );
      }),
    );

    r.get("/launches", this.wrap(async (req, res) => res.json(await this.analytics.launches(this.limit(req, 60, 200)))));
    r.get("/launchpad-status", this.wrap(async (_req, res) => res.json(await this.analytics.launchpadStatus())));

    r.get("/trending", this.wrap(async (req, res) => {
      const pairs = await this.analytics.trending(this.limit(req, 50, 200));
      await this.refreshLogosOnPairs(pairs);
      res.json(pairs);
    }));
    r.get("/gainers", this.wrap(async (req, res) => {
      const pairs = await this.analytics.gainers(this.limit(req, 50, 200));
      await this.refreshLogosOnPairs(pairs);
      res.json(pairs);
    }));
    r.get("/losers", this.wrap(async (req, res) => {
      const pairs = await this.analytics.losers(this.limit(req, 50, 200));
      await this.refreshLogosOnPairs(pairs);
      res.json(pairs);
    }));
    r.get("/movers", this.wrap(async (req, res) => {
      const limit = this.limit(req, 50, 200);
      const { gainers, losers } = await this.analytics.movers(limit);
      await Promise.all([
        this.refreshLogosOnPairs(gainers),
        this.refreshLogosOnPairs(losers),
      ]);
      res.json({ gainers, losers });
    }));

    r.get(
      "/search",
      this.wrap(async (req, res) => {
        const q = String(req.query.q ?? "");
        if (!q) return res.json({ tokens: [], pairs: [] });
        const result = await this.analytics.search(q, this.limit(req, 20, 100));
        await this.refreshLogosFromDb(result.tokens);
        await this.refreshLogosOnPairs(result.pairs);
        return res.json(result);
      }),
    );

    this.app.use("/api", r);

    // Nest Explorer + Nest Maps shared read API (mounted only when enabled).
    if (this.explorer) {
      this.app.use("/api/explorer", createExplorerRouter(this.explorer, this.logger, this.addressBackfiller));
      this.logger.info("Explorer API mounted", { base: "/api/explorer" });
    }

    // Central error handler.
    this.app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      this.logger.error("Request failed", { error: err instanceof Error ? err.message : String(err) });
      res.status(500).json({ error: "internal error" });
    });
  }

  /** Wrap an async handler so thrown errors reach the error middleware. */
  private wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
    return (req: Request, res: Response, next: NextFunction): void => {
      fn(req, res).catch(next);
    };
  }

  private limit(req: Request, fallback: number, max: number): number {
    const raw = Number.parseInt(String(req.query.limit ?? ""), 10);
    if (Number.isNaN(raw) || raw <= 0) return fallback;
    return Math.min(raw, max);
  }

  /** Apply stored logo URLs from DB — never blocks on external DexScreener calls. */
  private async refreshLogosFromDb<T extends { address: string; logoUrl: string | null }>(
    dtos: T[],
  ): Promise<void> {
    for (const d of dtos) {
      d.logoUrl = (await this.logoEnrichment.logoUrl(d.address)) ?? d.logoUrl;
    }
  }

  private async refreshLogosOnPairs(dtos: PairDTO[]): Promise<void> {
    for (const d of dtos) {
      d.base.logoUrl = (await this.logoEnrichment.logoUrl(d.base.address)) ?? d.base.logoUrl;
      d.quote.logoUrl = (await this.logoEnrichment.logoUrl(d.quote.address)) ?? d.quote.logoUrl;
    }
  }

  public async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const server = this.app.listen(this.config.port);
      this.server = server;

      server.once("listening", () => {
        this.logger.info("REST API listening", { port: this.config.port, base: "/api" });
        resolve();
      });

      server.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          this.logger.error("Port already in use — stop the other backend or change PORT", {
            port: this.config.port,
          });
        }
        reject(err);
      });
    });
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server?.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
    this.logger.info("REST API stopped");
  }
}

function clientIp(req: Request): string {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.length) return xf.split(",")[0]!.trim();
  if (Array.isArray(xf) && xf[0]) return xf[0].split(",")[0]!.trim();
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real.length) return real;
  return req.socket.remoteAddress ?? "unknown";
}

function classifyUa(ua: string | undefined): "browser" | "bot" | "script" | "unknown" {
  if (!ua) return "unknown";
  const s = ua.toLowerCase();
  if (/bot|crawl|spider|slurp|semrush|ahrefs|bytespider|gptbot|claude|scrapy/i.test(s)) return "bot";
  if (/curl|wget|python-requests|go-http|httpclient|okhttp|postman|insomnia/i.test(s)) return "script";
  if (/mozilla|chrome|safari|firefox|edg\/|opera|mobile|iphone|android/i.test(s)) return "browser";
  return "unknown";
}
