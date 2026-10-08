import cors, { type CorsOptions } from "cors";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Server } from "node:http";

import type { IChainClient, ILifecycle, ILogger, IMetrics } from "../interfaces";
import { HttpServerDrain } from "../lifecycle/httpServerDrain";
import { isShutdownError } from "../lifecycle/shutdown";
import type { LogoEnrichmentService } from "../services/LogoEnrichmentService";
import type { AppConfig } from "../types";
import type { AnalyticsService, LaunchDTO, ListedTokenDTO, PairDTO } from "./AnalyticsService";
import type { TrafficOpsCollector } from "../monitoring/TrafficOpsCollector";
import { truncateIp } from "../monitoring/TrafficOpsCollector";
import type { ExplorerService } from "../services/ExplorerService";
import type { AddressBackfiller } from "../indexers/core/AddressBackfiller";
import { createAlertsRouter, type AlertsApiDeps } from "./alertsRoutes";
import { createExplorerRouter } from "./explorerRoutes";
import { parseConfirmedQuery } from "./pairReserveGate";
import { parsePairVersionsQuery } from "./pairVersions";
import { secretsMatch } from "../shared/secretsMatch";
import { SingleFlightTtlCache } from "../utils/singleFlightTtlCache";

/**
 * REST API the frontend consumes. All data is served from our own database, so
 * the frontend never hits DexScreener/CoinGecko and never gets rate-limited.
 *
 * Endpoints (all under /api; everything but /health sits behind the optional
 * API_AUTH_TOKEN gate — see {@link readAuthPolicy}):
 *   GET /health
 *   GET /stats
 *   GET /tokens?limit
 *   GET /tokens/:address
 *   GET /tokens/:address/swaps?limit
 *   GET /tokens/:address/trades?limit
 *   POST /tokens/candle-closes  (body: { tokens: [{ address, spotUsd? }] })
 *   GET /trades?limit&sinceHours
 *   GET /pairs?limit&sort=volume|liquidity|recent&versions=v2,v3&confirmed=1  (both optional; both filter before the limit)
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
  /** Closes the server without waiting on the web app's kept-alive sockets (stop()). */
  private drain: HttpServerDrain | undefined;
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
  /**
   * Short-TTL + single-flight cache for GET /launches. Uncached, every request
   * re-ran AnalyticsService.launches — a sequential per-row enrichment loop
   * (pair, token DTO, price, native reserve: ~4-5 point queries per launch, so
   * ~240+ round trips at the default limit) against the same Postgres the
   * indexer writes to — while the launchpads page polls it from every open
   * tab. One rebuild per TTL per limit; concurrent cold callers share a single
   * in-flight build. Key space is bounded by the route's limit clamp (1..200).
   */
  private readonly launchesCache = new Map<string, { at: number; value: LaunchDTO[] }>();
  private readonly launchesCacheTtlMs = 5000;
  private readonly launchesInflight = new Map<string, Promise<LaunchDTO[]>>();
  /**
   * Short-TTL + single-flight cache for GET /pairs/:address, keyed by the
   * lowercased address. Uncached it measured ~330 ms a call (pair read, 24h
   * rollup, price-enriched DTO, logo read) and the pair page polls it every
   * 15 s per viewer, so N viewers of one pair cost N builds per poll. Holds
   * the finished response — logos applied — so a hit is the same bytes a
   * fresh build would send. "Not found" is not cached (a new pair shows up at
   * once); errors never are. Bounded LRU, so a scan of junk addresses cannot
   * grow it.
   */
  private readonly pairCache = new SingleFlightTtlCache<string, PairDTO | undefined>(2000, 5000);
  /**
   * Same treatment for GET /listed-tokens (the screener's server render:
   * ~45 ms and 68 KB a call, uncached). Keyed by the normalized sort plus the
   * clamped limit, so the key space is small and fixed.
   */
  private readonly listedTokensCache = new SingleFlightTtlCache<string, ListedTokenDTO[]>(128, 5000);
  private readonly corsPolicy: CorsPolicy;
  private readonly proxyTrust: ProxyTrustPolicy;
  private readonly authPolicy: AuthPolicy;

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
    private readonly alertsApi?: AlertsApiDeps,
  ) {
    this.logger = logger.child("api");
    this.corsPolicy = readCorsPolicy();
    this.proxyTrust = readProxyTrust();
    this.authPolicy = readAuthPolicy();
    this.app = express();
    this.app.use(cors(corsOptions(this.corsPolicy)));
    this.app.use(express.json());
    if (this.metrics) this.app.use(this.metricsMiddleware());
    this.app.use(this.rateLimiter());
    this.app.use(this.authGate());
    this.registerRoutes();
  }

  /**
   * Fixed-window rate limiter (dependency-free), one bucket per caller per
   * minute. No-ops when the cap that applies to the caller is <= 0.
   * Per-process state, so behind multiple workers the effective cap is
   * `rpm × workers`; enforce real distributed limits at the reverse proxy.
   * 429s are still recorded by the metrics middleware.
   *
   * Unauthenticated buckets are keyed off `clientIp`, so that cap is only as
   * trustworthy as TRUST_PROXY_HEADERS: with a forwarded header trusted that no
   * proxy actually rewrites, a caller can rotate it and mint a fresh bucket
   * per request.
   *
   * Callers presenting a valid API_AUTH_TOKEN skip those shared buckets. WHY
   * (2026-10-06): the Next.js BFF is the only browser-facing caller and it
   * forwards no visitor IP, so every website visitor landed in ONE bucket —
   * the droplet's address — and at 120/min about ten pair-page viewers
   * exhausted it; the BFF turns the 429 into null and the charts render empty.
   * Token holders are still capped, on a budget of their own: the BFF's
   * app/api routes limit each visitor by their real IP (lib/rate-limit.ts),
   * but its server-rendered pages call here with the token and NO per-visitor
   * limit, so a client looping distinct page URLs arrives as the BFF and only
   * this ceiling stands between it and Postgres (API_RATE_LIMIT_AUTHED_RPM,
   * default 6000/min; 0 = uncapped). A missing or wrong token is counted
   * exactly as before, so a flood of guesses is still capped before the gate
   * 401s it; with no API_AUTH_TOKEN configured nothing is exempt; and the
   * loopback exemption is no bypass here, since it proves nothing about who
   * is calling.
   *
   * Every 429 is reported: once a minute, one warning per bucket class that
   * turned anyone away, with the count — never the token, addresses truncated.
   */
  private rateLimiter() {
    const windowMs = 60_000;
    // One map per class, never one map with a key prefix: the unauthenticated
    // key comes from clientIp, which believes forwarded headers the caller
    // writes, so a `cf-connecting-ip: token|<the BFF's address>` header landed
    // in the token holders' bucket and spent the BFF's budget before the gate
    // 401'd it. Token holders are keyed on the socket peer, which no header
    // can change.
    const unauthenticated = bucketClass("unauthenticated", this.config.apiRateLimitRpm);
    const token = bucketClass("token", this.config.apiRateLimitAuthedRpm);
    if (unauthenticated.cap > 0 || token.cap > 0) {
      // Once a minute: sweep expired buckets so the maps can't grow unbounded
      // with unique IPs, and report what each class rejected in that minute.
      const sweep = setInterval(() => {
        const now = Date.now();
        for (const cls of [unauthenticated, token]) {
          for (const [key, b] of cls.buckets) if (now >= b.reset) cls.buckets.delete(key);
          if (cls.rejected === 0) continue;
          this.logger.warn("API rate limit rejected requests in the last minute", {
            bucket: cls.name,
            rejected: cls.rejected,
            capPerMinute: cls.cap,
            lastClient: cls.lastClient,
          });
          cls.rejected = 0;
          cls.lastClient = null;
        }
      }, windowMs);
      sweep.unref?.();
    }
    return (req: Request, res: Response, next: NextFunction): void => {
      const authed = presentsApiToken(req, this.authPolicy);
      const cls = authed ? token : unauthenticated;
      if (cls.cap <= 0) {
        next();
        return;
      }
      const key = authed
        ? (req.socket.remoteAddress ?? "unknown").slice(0, MAX_IP_LENGTH)
        : truncateIp(clientIp(req, this.proxyTrust)) || "unknown";
      const now = Date.now();
      let b = cls.buckets.get(key);
      if (!b || now >= b.reset) {
        b = { count: 0, reset: now + windowMs };
        cls.buckets.set(key, b);
      }
      b.count += 1;
      if (b.count > cls.cap) {
        cls.rejected += 1;
        cls.lastClient = truncateIp(key);
        res.setHeader("Retry-After", String(Math.ceil((b.reset - now) / 1000)));
        res.status(429).json({ error: "rate_limited" });
        return;
      }
      next();
    };
  }

  /**
   * Shared-secret gate, off unless API_AUTH_TOKEN is set — see
   * {@link readAuthPolicy} for why unset means open here.
   *
   * Registered after the limiter so a flood of unauthenticated requests is
   * capped before it is rejected, and after the metrics middleware so 401s show
   * up as errors on the ops dashboard rather than vanishing. CORS preflights
   * never reach it: `cors()` answers OPTIONS itself, which matters because a
   * browser cannot attach a custom header to a preflight.
   */
  private authGate() {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (HEALTH_PATH.test(req.path) || apiAuthAllowed(req, this.authPolicy)) {
        next();
        return;
      }
      res.status(401).json({ error: "unauthorized" });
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

  /** GET /pairs/:address payload — logos applied — behind {@link pairCache}; undefined = 404. */
  private pairPayload(address: string): Promise<PairDTO | undefined> {
    return this.pairCache.get(address, async () => {
      const pair = await this.analytics.pair(address);
      if (pair) await this.refreshLogosOnPairs([pair]);
      return pair;
    });
  }

  /** GET /listed-tokens payload behind {@link listedTokensCache}. */
  private listedTokensPayload(limit: number, sort: ListedTokenSort): Promise<ListedTokenDTO[]> {
    return this.listedTokensCache.get(`${sort}|${limit}`, () => this.analytics.listedTokens(limit, sort));
  }

  /** GET /launches payload behind the per-limit TTL + single-flight cache (see field docs). */
  private async launchesPayload(limit: number): Promise<LaunchDTO[]> {
    const key = String(limit);
    const hit = this.launchesCache.get(key);
    if (hit && Date.now() - hit.at < this.launchesCacheTtlMs) return hit.value;
    const inflight = this.launchesInflight.get(key);
    if (inflight) return inflight;
    const pending = this.analytics
      .launches(limit)
      .then((value) => {
        this.launchesCache.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        // On failure the stale entry (if any) survives for the next TTL check
        // and the error propagates to wrap()'s handler; a later request retries.
        this.launchesInflight.delete(key);
      });
    this.launchesInflight.set(key, pending);
    return pending;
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
        // Fall back to the raw path only when no route matched (404s, bare
        // prefix hits) — the old `||` fallback could never fire, since the
        // template above is non-empty even with an empty pattern.
        const label = pattern
          ? `${req.method} ${req.baseUrl}${pattern}`
          : `${req.method} ${req.path}`;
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
            ip: truncateIp(clientIp(req, this.proxyTrust)),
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
    // Capped at 1,000 — the old 5,000 max let one poller pull multi-MB payloads.
    r.get(
      "/trades",
      this.wrap(async (req, res) => {
        const limit = this.limit(req, 50, 1000);
        const sinceHoursRaw = Number.parseFloat(String(req.query.sinceHours ?? ""));
        const sinceTs =
          Number.isFinite(sinceHoursRaw) && sinceHoursRaw > 0
            ? Math.floor(Date.now() / 1000) - Math.floor(sinceHoursRaw * 3600)
            : undefined;
        // Dust floor for the Live Feed. Filtered in SQL so `limit` still yields
        // `limit` rows above the floor rather than however many survive.
        const minUsdRaw = Number.parseFloat(String(req.query.minUsd ?? ""));
        const minUsd =
          Number.isFinite(minUsdRaw) && minUsdRaw > 0 ? minUsdRaw : undefined;
        res.json(await this.analytics.recentTrades(limit, sinceTs, minUsd));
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
        // Optional AMM-family filter, e.g. versions=v2,v3 for the DeFi LP surface.
        // Absent = every version, exactly as before the parameter existed.
        const versions = parsePairVersionsQuery(req.query.versions);
        if (versions === null) {
          return res.status(400).json({ error: "versions may name only v2, v3 and v4" });
        }
        // Optional reserve gate (confirmed=1), also for the DeFi LP surface: only
        // pools whose stored reserves the DB can stand behind (pairReserveGate.ts).
        const confirmed = parseConfirmedQuery(req.query.confirmed);
        if (confirmed === null) {
          return res.status(400).json({ error: "confirmed may be only 1 or 0" });
        }
        const sort = (String(req.query.sort ?? "volume") as "volume" | "liquidity" | "recent");
        const pairs = await this.analytics.pairs(this.limit(req, 100, 1000), sort, versions, confirmed);
        await this.refreshLogosOnPairs(pairs);
        return res.json(pairs);
      }),
    );

    r.get(
      "/listed-tokens",
      this.wrap(async (req, res) => {
        // Logos are already on the token rows from the batch read — skip the
        // per-row logoEnrichment pass (it was N extra DB round-trips).
        res.json(
          await this.listedTokensPayload(
            this.limit(req, 100, 1000),
            normalizeListedTokenSort(req.query.sort),
          ),
        );
      }),
    );

    r.get(
      "/pairs/:address",
      this.wrap(async (req, res) => {
        const pair = await this.pairPayload(String(req.params.address).toLowerCase());
        if (!pair) return res.status(404).json({ error: "pair not found" });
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

    // ── Verified Top Traders (global clamp-PnL board + receipts) ──
    r.get(
      "/traders/leaderboard",
      this.wrap(async (req, res) => {
        res.json(
          await this.analytics.traderLeaderboard(
            this.limit(req, 50, 200),
            {
              minTrades: this.config.traderBoard.minTrades,
              minVolumeUsd: this.config.traderBoard.minVolumeUsd,
            },
            // Suspected market makers / MEV bots are hidden unless asked for.
            String(req.query.includeAutomated ?? "") === "1",
          ),
        );
      }),
    );
    r.get(
      "/traders/:address/pnl",
      this.wrap(async (req, res) => {
        const address = String(req.params.address).toLowerCase();
        if (!/^0x[a-f0-9]{40}$/.test(address)) {
          return res.status(400).json({ error: "invalid address" });
        }
        return res.json(
          await this.analytics.traderPnlBreakdown(address, this.limit(req, 25, 100)),
        );
      }),
    );
    r.get(
      "/traders/:address/replay/:token",
      this.wrap(async (req, res) => {
        const address = String(req.params.address).toLowerCase();
        const token = String(req.params.token).toLowerCase();
        if (!/^0x[a-f0-9]{40}$/.test(address) || !/^0x[a-f0-9]{40}$/.test(token)) {
          return res.status(400).json({ error: "invalid address" });
        }
        const replay = await this.analytics.traderReplay(address, token);
        if (!replay) return res.status(404).json({ error: "unknown token" });
        return res.json(replay);
      }),
    );
    r.get(
      "/traders/:address/trades",
      this.wrap(async (req, res) => {
        const address = String(req.params.address).toLowerCase();
        if (!/^0x[a-f0-9]{40}$/.test(address)) {
          return res.status(400).json({ error: "invalid address" });
        }
        const beforeTs = Number.parseInt(String(req.query.beforeTs ?? ""), 10);
        return res.json(
          await this.analytics.traderTrades(
            address,
            this.limit(req, 50, 200),
            Number.isFinite(beforeTs) && beforeTs > 0 ? beforeTs : undefined,
          ),
        );
      }),
    );

    r.get("/launches", this.wrap(async (req, res) => res.json(await this.launchesPayload(this.limit(req, 60, 200)))));
    r.get("/launchpad-status", this.wrap(async (_req, res) => res.json(await this.analytics.launchpadStatus())));
    r.get("/deployers/:address", this.wrap(async (req, res) => {
      const address = String(req.params.address ?? "");
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return res.status(400).json({ error: "invalid address" });
      const dossier = await this.analytics.deployerDossier(address);
      if (!dossier) return res.status(404).json({ error: "no launches by this deployer" });
      return res.json(dossier);
    }));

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

    // Nest Alerts rules/inbox API (mounted only when the alerts subsystem has
    // its Postgres store — same gating as the evaluator, spec §7).
    if (this.alertsApi) {
      this.app.use("/api/alerts", createAlertsRouter(this.alertsApi, this.logger));
      this.logger.info("Alerts API mounted", { base: "/api/alerts" });
    }

    // Central error handler.
    this.app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const error = err instanceof Error ? err.message : String(err);
      // A request that outlived the shutdown drain and met the closed pools: a quiet stop.
      if (this.drain?.draining && isShutdownError(err)) this.logger.info("Request failed", { error, stopping: true });
      else this.logger.error("Request failed", { error });
      res.status(500).json({ error: "internal error" });
    });
  }

  /** Wrap an async handler so thrown errors reach the error middleware. */
  private wrap(fn: (req: Request, res: Response) => unknown) {
    return (req: Request, res: Response, next: NextFunction): void => {
      // Promise.resolve so sync handlers (and their throws) route through the
      // same error path as async ones.
      Promise.resolve()
        .then(() => fn(req, res))
        .catch(next);
    };
  }

  private limit(req: Request, fallback: number, max: number): number {
    const raw = Number.parseInt(String(req.query.limit ?? ""), 10);
    if (Number.isNaN(raw) || raw <= 0) return fallback;
    return Math.min(raw, max);
  }

  /**
   * Apply stored logo URLs from DB — never blocks on external DexScreener calls.
   * One batched read for the whole response: per-row lookups meant `?limit=1000`
   * issued 1000 sequential SELECTs, which is a round-trip each on Postgres.
   */
  private async refreshLogosFromDb<T extends { address: string; logoUrl: string | null }>(
    dtos: T[],
  ): Promise<void> {
    if (dtos.length === 0) return;
    const logos = await this.logoEnrichment.logoUrls(dtos.map((d) => d.address));
    for (const d of dtos) {
      d.logoUrl = logos.get(d.address.toLowerCase()) ?? d.logoUrl;
    }
    this.enrichMissingInBackground(
      dtos.filter((d) => !d.logoUrl).map((d) => d.address),
    );
  }

  private async refreshLogosOnPairs(dtos: PairDTO[]): Promise<void> {
    if (dtos.length === 0) return;
    const logos = await this.logoEnrichment.logoUrls(
      dtos.flatMap((d) => [d.base.address, d.quote.address]),
    );
    for (const d of dtos) {
      d.base.logoUrl = logos.get(d.base.address.toLowerCase()) ?? d.base.logoUrl;
      d.quote.logoUrl = logos.get(d.quote.address.toLowerCase()) ?? d.quote.logoUrl;
    }
    this.enrichMissingInBackground(
      dtos.flatMap((d) => [d.base, d.quote]).filter((t) => !t.logoUrl).map((t) => t.address),
    );
  }

  /**
   * Fire-and-forget DexScreener enrichment for addresses this response served
   * without a logo — what users look at heals first. The service dedupes
   * in-flight work, respects the negative cache, and caps each burst, so this
   * is safe to call on every response. Never blocks or fails the request.
   */
  private enrichMissingInBackground(addresses: string[]): void {
    if (addresses.length === 0) return;
    void this.logoEnrichment.enrich(addresses).catch(() => {});
  }

  public async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const server = this.app.listen(this.config.port);
      this.server = server;
      this.drain = new HttpServerDrain(server);

      server.once("listening", () => {
        this.logger.info("REST API listening", {
          port: this.config.port,
          base: "/api",
          corsOrigins: this.corsPolicy.any
            ? "*"
            : this.corsPolicy.origins.length > 0
              ? this.corsPolicy.origins.join(",")
              : "localhost",
          trustProxyHeaders: this.proxyTrust.mode,
          auth: !this.authPolicy.token
            ? "open"
            : this.authPolicy.allowLoopback
              ? "token (loopback exempt)"
              : "token",
          rateLimit: rateLimitMode(
            this.config.apiRateLimitRpm,
            this.config.apiRateLimitAuthedRpm,
            Boolean(this.authPolicy.token),
          ),
        });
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

  /**
   * Resolves once every response in flight has gone out and its socket has
   * closed. A client that keeps reusing a kept-alive socket no longer holds
   * this open: see {@link HttpServerDrain}.
   */
  public async stop(): Promise<void> {
    if (!this.server || !this.drain) return;
    await this.drain.close();
    this.server = undefined;
    this.logger.info("REST API stopped");
  }
}

type ListedTokenSort = "volume" | "liquidity" | "mcap" | "recent";

/**
 * The listed-tokens sort a query names, as the cache key and the build both
 * see it. Anything unrecognized already ranked by volume all the way down
 * (listing read, fetch window, final sort), so mapping it to "volume" here
 * changes no response — it only stops junk values minting cache entries.
 */
export function normalizeListedTokenSort(raw: unknown): ListedTokenSort {
  const sort = String(raw ?? "volume");
  return sort === "liquidity" || sort === "mcap" || sort === "recent" ? sort : "volume";
}

/** Bucket keys live in a per-process map and in traffic events — keep them short. */
const MAX_IP_LENGTH = 64;

/** One class of rate-limit buckets: its cap, its buckets, and the 429s it served since the last report. */
interface BucketClass {
  readonly name: "unauthenticated" | "token";
  readonly cap: number;
  readonly buckets: Map<string, { count: number; reset: number }>;
  rejected: number;
  /** Truncated address of the latest caller turned away — never a full IP. */
  lastClient: string | null;
}

function bucketClass(name: BucketClass["name"], cap: number): BucketClass {
  return { name, cap, buckets: new Map(), rejected: 0, lastClient: null };
}

const PROXY_TRUST_MODES = ["none", "cloudflare", "x-real-ip", "x-forwarded-for", "all"] as const;

type ProxyTrustMode = (typeof PROXY_TRUST_MODES)[number];

interface ProxyTrustPolicy {
  readonly mode: ProxyTrustMode;
  readonly hops: number;
}

/**
 * Which forwarded headers a proxy in front of THIS port overwrites, and may
 * therefore be believed when resolving the client IP. Same contract and same
 * variable names as the web app's `lib/http/client-ip.ts`, so one setting
 * describes the whole deployment:
 *   none            — believe nothing; key off the socket peer only
 *   cloudflare      — cf-connecting-ip
 *   x-real-ip       — x-real-ip
 *   x-forwarded-for — x-forwarded-for
 *   all (default)   — cf-connecting-ip, then x-real-ip, then x-forwarded-for
 * Set `none` whenever :4000 is reachable from the internet: anything else lets a
 * client pick its own rate-limit bucket by rotating the header.
 */
function readProxyTrust(): ProxyTrustPolicy {
  const rawMode = process.env.TRUST_PROXY_HEADERS?.trim().toLowerCase();
  let mode: ProxyTrustMode = "all";
  if (rawMode) {
    const match = PROXY_TRUST_MODES.find((m) => m === rawMode);
    if (!match) {
      throw new Error(
        `Environment variable TRUST_PROXY_HEADERS must be one of ${PROXY_TRUST_MODES.join(", ")}, got "${rawMode}"`,
      );
    }
    mode = match;
  }

  const rawHops = process.env.TRUSTED_PROXY_HOPS?.trim();
  let hops = 1;
  if (rawHops) {
    hops = Number.parseInt(rawHops, 10);
    if (Number.isNaN(hops) || hops < 1 || hops > 10) {
      throw new Error(`Environment variable TRUSTED_PROXY_HOPS must be an integer 1-10, got "${rawHops}"`);
    }
  }

  return { mode, hops };
}

function headerIp(req: Request, name: string): string | null {
  const raw = req.headers[name];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value ? value.slice(0, MAX_IP_LENGTH) : null;
}

/**
 * A proxy appends to x-forwarded-for, so only the rightmost `hops` entries were
 * written by our own infrastructure; anything further left came from the client.
 */
function forwardedForIp(req: Request, hops: number): string | null {
  const raw = req.headers["x-forwarded-for"];
  const value = Array.isArray(raw) ? raw.join(",") : raw;
  if (!value) return null;
  const chain = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (chain.length === 0) return null;
  return chain[Math.max(chain.length - hops, 0)].slice(0, MAX_IP_LENGTH);
}

/**
 * Best-effort client IP from the forwarded headers this deployment trusts,
 * falling back to the socket peer — unlike the web app we always have one, and
 * an untrusted-header request must still land in *some* bucket.
 */
export function clientIp(req: Request, trust: ProxyTrustPolicy): string {
  const socketIp = req.socket.remoteAddress?.slice(0, MAX_IP_LENGTH) ?? "unknown";
  switch (trust.mode) {
    case "none":
      return socketIp;
    case "cloudflare":
      return headerIp(req, "cf-connecting-ip") ?? socketIp;
    case "x-real-ip":
      return headerIp(req, "x-real-ip") ?? socketIp;
    case "x-forwarded-for":
      return forwardedForIp(req, trust.hops) ?? socketIp;
    default:
      return (
        headerIp(req, "cf-connecting-ip") ??
        headerIp(req, "x-real-ip") ??
        forwardedForIp(req, trust.hops) ??
        socketIp
      );
  }
}

/** Liveness probes must never hold the secret. Express matches the route either way. */
const HEALTH_PATH = /^\/api\/health\/?$/;

/** Same convention as the monitoring server's `x-nest-ops-token` ingest header. */
const API_AUTH_HEADER = "x-nest-api-token";

/** A guessable secret is worse than none — it only looks shut. */
const MIN_AUTH_TOKEN_LENGTH = 16;

const LOOPBACK_ADDRESS = /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/;

interface AuthPolicy {
  /** Unset = gate disabled, every caller allowed through. */
  readonly token: string | undefined;
  readonly allowLoopback: boolean;
}

/**
 * Optional shared secret every `/api` caller must present in `x-nest-api-token`,
 * mirroring the `x-nest-ops-token` convention of the monitoring ingest routes.
 *
 * Unset means OPEN, deliberately — not copied from that server, where an unset
 * token leaving *writes* unauthenticated is a real hole. This surface is
 * read-only public market data; the risk it carries is that reaching :4000
 * directly routes around the Next.js layer's rate limits and caches, not
 * disclosure. And the Next server fetches `NEST_API_URL` with no secret today,
 * so a closed default would take every current deployment offline the moment it
 * upgraded. Turn the gate on once :4000 is reachable beyond its own host.
 *
 * API_AUTH_ALLOW_LOOPBACK exempts same-host callers, which is what lets the gate
 * be turned on before the web app is taught to send the header. It is judged
 * from the socket peer and never from a forwarded header, since a header-derived
 * exemption would be forgeable by exactly the callers the gate exists to stop.
 * Leave it off if anything on this host proxies public traffic into this port —
 * that traffic arrives from 127.0.0.1 too, and would inherit the exemption.
 */
function readAuthPolicy(): AuthPolicy {
  const token = process.env.API_AUTH_TOKEN?.trim();
  if (token && token.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `Environment variable API_AUTH_TOKEN must be at least ${MIN_AUTH_TOKEN_LENGTH} characters, got ${token.length}`,
    );
  }
  const rawLoopback = process.env.API_AUTH_ALLOW_LOOPBACK?.trim().toLowerCase();
  return {
    token: token || undefined,
    allowLoopback: rawLoopback ? ["1", "true", "yes", "on"].includes(rawLoopback) : false,
  };
}

export function apiAuthAllowed(req: Request, policy: AuthPolicy): boolean {
  if (!policy.token) return true;
  if (policy.allowLoopback && LOOPBACK_ADDRESS.test(req.socket.remoteAddress ?? "")) return true;
  return presentsApiToken(req, policy);
}

/**
 * Whether the caller presented the configured API_AUTH_TOKEN — the one proof
 * that it is the BFF or another trusted server caller, which is what the rate
 * limiter's exemption keys on. Unlike {@link apiAuthAllowed} this is false
 * when no token is configured: a gate that is off makes nobody trusted.
 */
export function presentsApiToken(req: Request, policy: AuthPolicy): boolean {
  if (!policy.token) return false;
  const raw = req.headers[API_AUTH_HEADER];
  const provided = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return provided ? secretsMatch(provided, policy.token) : false;
}

/**
 * The limiter mode for the boot log, e.g. "120/min per IP; token callers
 * 6000/min per socket peer". Takes only whether a token is configured, never
 * the token.
 */
export function rateLimitMode(rpm: number, authedRpm: number, tokenConfigured: boolean): string {
  const perIp = rpm > 0 ? `${rpm}/min per IP` : "off";
  if (!tokenConfigured) return `${perIp}; no API_AUTH_TOKEN, so no caller is exempt`;
  return `${perIp}; token callers ${authedRpm > 0 ? `${authedRpm}/min per socket peer` : "uncapped"}`;
}

const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

interface CorsPolicy {
  /** `API_CORS_ORIGINS=*` — allow any browser origin, as the old `cors()` did. */
  readonly any: boolean;
  /** Exact origins to allow. Empty = the localhost-only development default. */
  readonly origins: readonly string[];
}

/**
 * Browser origins allowed to READ responses from this port. Comma-separated full
 * origins (scheme + host + port); `*` restores allow-all. Unset allows only
 * localhost, which is what local development needs and nothing else: the web app
 * reaches this API server-to-server via NEST_API_URL, so a browser-facing
 * deployment of :4000 has to name its origins here.
 */
function readCorsPolicy(): CorsPolicy {
  const raw = process.env.API_CORS_ORIGINS?.trim();
  if (!raw) return { any: false, origins: [] };
  if (raw === "*") return { any: true, origins: [] };
  return {
    any: false,
    origins: [
      ...new Set(
        raw
          .split(",")
          .map((s) => s.trim().toLowerCase().replace(/\/$/, ""))
          .filter(Boolean),
      ),
    ],
  };
}

export function corsOriginAllowed(origin: string, policy: CorsPolicy): boolean {
  if (policy.any) return true;
  const normalized = origin.trim().toLowerCase();
  if (policy.origins.length === 0) return LOCALHOST_ORIGIN.test(normalized);
  return policy.origins.includes(normalized);
}

/**
 * A disallowed origin gets no `Access-Control-Allow-Origin` (the browser then
 * refuses the response) rather than an error — and a request with NO Origin is
 * never a browser cross-origin read at all, so server-to-server callers (the
 * Next BFF, curl, health probes) pass through untouched whatever this is set to.
 */
function corsOptions(policy: CorsPolicy): CorsOptions {
  return {
    origin: (origin, cb) => {
      if (policy.any) return cb(null, "*");
      if (!origin) return cb(null, false);
      return cb(null, corsOriginAllowed(origin, policy) ? origin : false);
    },
    methods: ["GET", "HEAD", "POST", "OPTIONS"],
  };
}

function classifyUa(ua: string | undefined): "browser" | "bot" | "script" | "unknown" {
  if (!ua) return "unknown";
  const s = ua.toLowerCase();
  if (/bot|crawl|spider|slurp|semrush|ahrefs|bytespider|gptbot|claude|scrapy/i.test(s)) return "bot";
  if (/curl|wget|python-requests|go-http|httpclient|okhttp|postman|insomnia/i.test(s)) return "script";
  if (/mozilla|chrome|safari|firefox|edg\/|opera|mobile|iphone|android/i.test(s)) return "browser";
  return "unknown";
}
