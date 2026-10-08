import { config as loadDotenv } from "dotenv";

import { TELEGRAM_BOT_USERNAME_RE, resolveExternalChannels } from "../alerts/externalChannels";
import { LAUNCHPADS } from "../launchpads/registry";
import { parseDiscordWebhookUrl } from "../notify/discordWebhookApi";
import { decodeSecretBoxKey } from "../notify/secretBox";
import { TELEGRAM_CHAT_ID_RE, parseTelegramBotToken } from "../notify/telegramApi";
import type { AppConfig, LogLevel, NestRole, OpsNotifyWireFormat, PoolProvenanceMode } from "../types";

/**
 * Loads and validates configuration from the environment exactly once.
 *
 * This is the ONLY place `process.env` is read. Everything else receives a typed
 * `AppConfig` via dependency injection, keeping the rest of the code free of
 * global state and easy to test.
 */

const VALID_LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

/**
 * Minimum headroom (blocks) EXPLORER_MAX_LAG_BLOCKS must have over
 * EXPLORER_BACKFILL_BLOCKS when the fast-forward valve is enabled. The jump
 * parks the watermark backfillBlocks behind head, and the head keeps moving
 * (~10 blk/s) while the first post-jump windows process — without real
 * headroom the landing point re-trips the valve and the indexer jump-loops
 * forever, ingesting nothing while looking healthy (2026-08-12 incident).
 * ~2000 blocks ≈ 200s of chain: enough to absorb head advance + a slow first
 * window with a wide margin.
 */
export const EXPLORER_LAG_SAFETY_MARGIN_BLOCKS = 2000;

/**
 * Default per-minute ceiling for callers presenting API_AUTH_TOKEN, counted
 * per socket peer (ApiServer.rateLimiter). Roughly double the ~3,000/min
 * estimated for 100 concurrent pair-page viewers, who all reach the API as the
 * one BFF. A ceiling rather than none because the BFF's server-rendered pages
 * call the API with the token but without any per-visitor limit.
 */
export const API_RATE_LIMIT_AUTHED_RPM_DEFAULT = 6000;

function requireString(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function optionalString(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

/**
 * Same floor, and the same refusal to start, as API_AUTH_TOKEN
 * (ApiServer.readAuthPolicy): a guessable secret is worse than none — it
 * only looks shut. MONITOR_INGEST_TOKEN also keys the ops-notify seal when
 * OPS_NOTIFY_CONFIG_KEY is unset.
 */
export const MIN_SHARED_SECRET_LENGTH = 16;

function optionalSecret(name: string): string | undefined {
  const value = optionalString(name);
  if (value !== undefined && value.length < MIN_SHARED_SECRET_LENGTH) {
    throw new Error(
      `Environment variable ${name} must be at least ${MIN_SHARED_SECRET_LENGTH} characters, got ${value.length}`,
    );
  }
  return value;
}

/**
 * How a rejected value is echoed in a boot error. A .env with a mangled line
 * ending glues the next line onto this value ("3000RPC_URL=https://<host>/<key>"),
 * so a value holding "=" or "://", or longer than any legitimate number or
 * enum here, is described by its length instead of printed.
 */
function quoteRejected(raw: string): string {
  return raw.length > 24 || /=|:\/\//.test(raw)
    ? `a ${raw.length}-character value (not printed: it may hold another line or a URL)`
    : `"${raw}"`;
}

function parseInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  // Strict: the whole value must be an integer. Number.parseInt stops at the
  // first bad character, so "3000LOG_CHUNK_SIZE=2000" — a .env with a mangled
  // line ending gluing two lines together — silently parsed as 3000 AND
  // swallowed the next variable. Failing loudly at boot beats running an
  // indexer on half its configuration.
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Environment variable ${name} must be an integer, got ${quoteRejected(raw)}`);
  }
  return Number.parseInt(trimmed, 10);
}

function parseFloatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  // Strict for the same reason as parseInteger; scientific notation stays
  // legal (.env.example documents MAX_MARKET_CAP_USD=1e15).
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    throw new Error(`Environment variable ${name} must be a number, got ${quoteRejected(raw)}`);
  }
  return Number.parseFloat(trimmed);
}

function parseBoolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

// The runtime-only fan-out format "multi" is deliberately absent: one env
// variable names one wire format.
const OPS_NOTIFY_FORMATS: readonly OpsNotifyWireFormat[] = [
  "discord",
  "slack",
  "telegram",
  "ntfy",
  "generic",
  "log",
];

/** The ops-page wire format, or undefined when unset/unknown (warned at boot, never guessed). */
function parseOpsNotifyFormat(): OpsNotifyWireFormat | undefined {
  const raw = optionalString("OPS_NOTIFY_FORMAT")?.toLowerCase();
  return raw && (OPS_NOTIFY_FORMATS as readonly string[]).includes(raw)
    ? (raw as OpsNotifyWireFormat)
    : undefined;
}

/** True for an absolute http(s) URL — the only kind fetch() will deliver a page to. */
function isHttpUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Discord sender name for user alerts. Owner-ruling default (U6, "Nest
 * Alerts") — the owner may rename it through ALERTS_DISCORD_USERNAME.
 */
export const ALERTS_DISCORD_USERNAME_DEFAULT = "Nest Alerts";

/**
 * Discord answers 400 to EVERY send whose `username` override is 0 or >80
 * chars or contains "discord"/"clyde" — a bad name would read as a dead
 * webhook on every contact, so it falls back to the default instead.
 */
function isValidDiscordUsername(value: string): boolean {
  if (value.length < 1 || value.length > 80 || /discord|clyde/i.test(value)) return false;
  return [...value].every((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code > 0x1f && (code < 0x7f || code > 0x9f);
  });
}

/** An absolute https URL — what Discord will fetch an avatar from. */
function isHttpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** An http(s) origin(+path) links can be appended to: no query, no fragment. */
function parsePublicBaseUrl(value: string | undefined): string | undefined {
  if (!value || !isHttpUrl(value)) return undefined;
  const u = new URL(value);
  if (u.search || u.hash) return undefined;
  return value.replace(/\/+$/, "");
}

/** Parse a comma-separated list of addresses into a lowercased, de-duped array. */
function parseAddressList(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => /^0x[0-9a-f]{40}$/.test(s)),
    ),
  ];
}

function parseRole(): NestRole {
  const raw = process.env.NEST_ROLE?.trim().toLowerCase();
  if (!raw) return "all";
  if (raw !== "all" && raw !== "indexer" && raw !== "api" && raw !== "explorer") {
    throw new Error(`NEST_ROLE must be one of all, indexer, api, explorer, got ${quoteRejected(raw)}`);
  }
  return raw;
}

/**
 * Resolve THIS process's slice of the shared RPC budget.
 *
 * The RPC endpoint rate-limits globally (per API key / IP), but the role split
 * runs indexer/explorer/api as separate processes — each with its OWN
 * {@link HttpChainClient} and thus its own rate limiter, with no cross-process
 * coordination. Applying the full `RPC_MAX_RPS` in every process makes the
 * aggregate arrival rate N× the intended budget, which is exactly what trips the
 * endpoint's 429 storm (and then every role's retry/backoff piles on).
 *
 * So `RPC_MAX_RPS` / `RPC_MAX_CONCURRENCY` are treated as the TOTAL endpoint
 * budget, and each role gets a fixed slice sized to its RPC appetite:
 *   - explorer: heaviest — full blocks + range logs + receipt backfill at head.
 *   - indexer:  moderate — one getLogs window per tick + pair/supply/V3 reads.
 *   - api:      light — mostly DB reads; only health/read-contract touch the RPC.
 *   - all:      the whole budget (single legacy process).
 * Shares default to sum ≈ 1.0 and are env-overridable, so the budget can be
 * retuned for a beefier RPC (or a different role mix) without code changes.
 *
 * RPC_MAX_RPS=0 means "no pacing at all" (self-hosted node): rate is the wrong
 * knob against a local node — the concurrency cap is the right governor — so 0
 * passes through unclamped and role shares don't apply to it (a share of "off"
 * is still "off"). Concurrency keeps its share split either way.
 */
function resolveRpcBudget(
  role: NestRole,
  rpsVar = "RPC_MAX_RPS",
  concurrencyVar = "RPC_MAX_CONCURRENCY",
): { maxRps: number; maxConcurrency: number } {
  const totalRps = Math.max(0, parseInteger(rpsVar, 25));
  const totalConcurrency = Math.max(1, parseInteger(concurrencyVar, 3));
  const rawShare =
    role === "explorer"
      ? parseFloatEnv("RPC_BUDGET_SHARE_EXPLORER", 0.7)
      : role === "indexer"
        ? parseFloatEnv("RPC_BUDGET_SHARE_INDEXER", 0.2)
        : role === "api"
          ? parseFloatEnv("RPC_BUDGET_SHARE_API", 0.1)
          : 1; // "all" — a single process owns the whole budget
  const share = Math.min(1, Math.max(0.01, rawShare));
  return {
    maxRps: totalRps === 0 ? 0 : Math.max(1, Math.round(totalRps * share)),
    maxConcurrency: Math.max(1, Math.round(totalConcurrency * share)),
  };
}

function parseExplorerBackend(): "sqlite" | "postgres" {
  const raw = process.env.EXPLORER_DB_BACKEND?.trim().toLowerCase();
  if (!raw || raw === "sqlite") return "sqlite";
  if (raw === "postgres" || raw === "postgresql" || raw === "pg") return "postgres";
  throw new Error(`EXPLORER_DB_BACKEND must be one of sqlite, postgres, got ${quoteRejected(raw)}`);
}

function parseDexBackend(): "sqlite" | "postgres" {
  const raw = process.env.DEX_DB_BACKEND?.trim().toLowerCase();
  if (!raw || raw === "sqlite") return "sqlite";
  if (raw === "postgres" || raw === "postgresql" || raw === "pg") return "postgres";
  throw new Error(`DEX_DB_BACKEND must be one of sqlite, postgres, got ${quoteRejected(raw)}`);
}

function parseLogLevel(fallback: LogLevel): LogLevel {
  const raw = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (!raw) return fallback;
  if (!VALID_LOG_LEVELS.includes(raw as LogLevel)) {
    throw new Error(`LOG_LEVEL must be one of ${VALID_LOG_LEVELS.join(", ")}, got ${quoteRejected(raw)}`);
  }
  return raw as LogLevel;
}

/**
 * DEX_POOL_PROVENANCE, default `observe`. A typo must not silently pick a
 * mode: either one would be wrong for the operator who meant the other.
 */
function parsePoolProvenance(): PoolProvenanceMode {
  const raw = process.env.DEX_POOL_PROVENANCE?.trim().toLowerCase();
  if (!raw) return "observe";
  if (raw === "observe" || raw === "enforce") return raw;
  throw new Error(`DEX_POOL_PROVENANCE must be one of observe, enforce, got ${quoteRejected(raw)}`);
}

export interface LoadConfigResult {
  readonly config: AppConfig;
  /** Non-fatal warnings surfaced during load (logged after the logger exists). */
  readonly warnings: string[];
}

export function loadConfig(): LoadConfigResult {
  // Populate process.env from a local .env file if present.
  loadDotenv();

  const warnings: string[] = [];

  // URL warnings name the variable, never the value: a provider URL carries
  // its API key as a path segment, and boot warnings go straight to the log.
  const rpcUrl = requireString("RPC_URL");
  if (!/^(wss?|https?):\/\//i.test(rpcUrl)) {
    warnings.push("RPC_URL is not an http(s) or ws(s) URL (it must start with http://, https://, ws:// or wss://).");
  }

  const chainIdRaw = optionalString("CHAIN_ID");
  const chainId = chainIdRaw ? Number.parseInt(chainIdRaw, 10) : undefined;

  // Required, not warned about: the wrapped native address is what tells every
  // consumer which side of a pool is the base token. Left unset, PriceService,
  // TokenListingService, AnalyticsService, TraderRollupService and SwapIndexer
  // all silently fall back to base=token0 — which INVERTS buy/sell on every pool
  // that holds WETH as token0, i.e. ~89% of trades on this chain. That failure
  // writes plausible-looking wrong rows rather than erroring, so it can run for
  // hours unnoticed; it already cost us ~1M mis-sided swap_archive rows. A
  // process that cannot orient a pool must not start.
  const wrappedNative = (optionalString("WRAPPED_NATIVE_ADDRESS") ?? "").toLowerCase();
  if (!wrappedNative) {
    throw new Error(
      "WRAPPED_NATIVE_ADDRESS is not set. It determines which token in a pool is " +
        "the base, so without it every WETH-as-token0 pool records buys as sells " +
        "and prices are wrong. Set it to the wrapped native token for this chain.",
    );
  }

  // The trusted factory set is a union so that no factory the code already
  // knows about can drop out of it through a missing .env line. The launchpad
  // registry's pool factories (Pons, Party, Openfair) live only in code, and the
  // V3 list used to be documentation only; leaving either out would reject every
  // new pad launch pool or every new V3 pool.
  const factories = parseAddressList("DEX_FACTORY_ADDRESSES");
  const v3Factories = parseAddressList("DEX_V3_FACTORY_ADDRESSES");
  const trustedFactories = [
    ...new Set([
      ...factories,
      ...v3Factories,
      ...LAUNCHPADS.flatMap((pad) => pad.poolFactories.map((f) => f.toLowerCase())),
      ...parseAddressList("DEX_TRUSTED_FACTORY_ADDRESSES"),
    ]),
  ];
  const poolProvenance = parsePoolProvenance();
  if (trustedFactories.length === 0) {
    warnings.push(
      "No trusted DEX factory is configured (DEX_FACTORY_ADDRESSES, DEX_V3_FACTORY_ADDRESSES, " +
        "DEX_TRUSTED_FACTORY_ADDRESSES and the launchpad registry are all empty) — " +
        (poolProvenance === "enforce"
          ? "with DEX_POOL_PROVENANCE=enforce no new V2/V3 pool will be discovered."
          : "every newly discovered V2/V3 pool will be counted as untrusted."),
    );
  }

  const role = parseRole();
  // Split the shared RPC rate/concurrency budget across the role-split processes
  // so their AGGREGATE load stays within the endpoint's global limit (prevents the
  // cross-process 429 storm). In "all" mode this is the full budget.
  const rpcBudget = resolveRpcBudget(role);

  // Secondary endpoint for automatic failover (unset = subsystem inert). Its
  // budget is share-split exactly like the primary's: on failover ALL roles'
  // traffic lands on it at once, so the same aggregate-limit math applies.
  const rpcFallbackUrl = optionalString("RPC_FALLBACK_URL");
  if (rpcFallbackUrl && !/^(wss?|https?):\/\//i.test(rpcFallbackUrl)) {
    warnings.push(
      "RPC_FALLBACK_URL is not an http(s) or ws(s) URL (it must start with http://, https://, ws:// or wss://).",
    );
  }
  if (rpcFallbackUrl && rpcFallbackUrl === rpcUrl) {
    warnings.push(
      "RPC_FALLBACK_URL is identical to RPC_URL — failover would just retry the same " +
        "endpoint. Point it at a different provider or leave it unset.",
    );
  }
  // A second endpoint the explorer gap healer may read from, only for blocks
  // the node cannot serve (2026-10-06: after a restore the node lacked the
  // hash-keyed records of seven blocks). Unset = such blocks wait in
  // explorer_blocked_blocks. The live tail never uses it.
  const explorerHealFallbackRpcUrl = optionalString("EXPLORER_HEAL_FALLBACK_RPC_URL");
  if (explorerHealFallbackRpcUrl && !/^(wss?|https?):\/\//i.test(explorerHealFallbackRpcUrl)) {
    warnings.push(
      "EXPLORER_HEAL_FALLBACK_RPC_URL is not an http(s) or ws(s) URL (it must start with http://, https://, ws:// or wss://).",
    );
  }
  const rpcFallbackBudget = resolveRpcBudget(
    role,
    "RPC_FALLBACK_MAX_RPS",
    "RPC_FALLBACK_MAX_CONCURRENCY",
  );
  // Lag-trip hysteresis: trip beyond MAX_HEAD_LAG, recover only within
  // RECOVERY_MAX_HEAD_LAG. A recovery bound above the trip bound would let a
  // node flap between the two, so it is clamped and the clamp is named.
  const failoverMaxHeadLag = Math.max(0, parseInteger("RPC_FAILOVER_MAX_HEAD_LAG", 1_000));
  const failoverRecoveryLagRaw = Math.max(0, parseInteger("RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG", 100));
  if (rpcFallbackUrl && failoverMaxHeadLag > 0 && failoverRecoveryLagRaw > failoverMaxHeadLag) {
    warnings.push(
      `RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG (${failoverRecoveryLagRaw}) is above RPC_FAILOVER_MAX_HEAD_LAG ` +
        `(${failoverMaxHeadLag}); using ${failoverMaxHeadLag}, which leaves no hysteresis between trip and recovery.`,
    );
  }
  // Explorer Plan A partition manager (design §5.1). The retirement band is
  // "HH-HH" in UTC hours; anything else keeps the default and warns.
  const retireWindowRaw = optionalString("EXPLORER_PARTITION_RETIRE_WINDOW_UTC");
  let partitionRetireWindow = { startHour: 12, endHour: 20 };
  if (retireWindowRaw !== undefined) {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(retireWindowRaw.trim());
    const startHour = m ? Number(m[1]) : NaN;
    const endHour = m ? Number(m[2]) : NaN;
    if (m && startHour >= 0 && startHour < endHour && endHour <= 24) {
      partitionRetireWindow = { startHour, endHour };
    } else {
      warnings.push(
        `EXPLORER_PARTITION_RETIRE_WINDOW_UTC must be "HH-HH" (start before end, UTC hours 0-24), got ${quoteRejected(retireWindowRaw)}; using 12-20.`,
      );
    }
  }
  const partitionTestBlocks = parseInteger("EXPLORER_PARTITION_TEST_BLOCKS", 0);

  // External alert channels: display/URL values are validated here so a bad
  // one is dropped (and warned below by NAME) rather than sent to a platform
  // that would refuse every message carrying it.
  const telegramUsernameRaw = optionalString("ALERTS_TELEGRAM_BOT_USERNAME")?.replace(/^@/, "");
  const discordUsernameRaw = optionalString("ALERTS_DISCORD_USERNAME");
  const discordAvatarRaw = optionalString("ALERTS_DISCORD_AVATAR_URL");
  const publicBaseRaw = optionalString("ALERTS_PUBLIC_BASE_URL");

  const config: AppConfig = {
    role,
    rpcUrl,
    rpcFallback: {
      url: rpcFallbackUrl,
      maxRps: rpcFallbackBudget.maxRps,
      maxConcurrency: rpcFallbackBudget.maxConcurrency,
      maxBurst: Math.max(1, parseInteger("RPC_FALLBACK_MAX_BURST", 24)),
      failureThreshold: Math.max(1, parseInteger("RPC_FAILOVER_THRESHOLD", 3)),
      probeIntervalMs: Math.max(1_000, parseInteger("RPC_FAILOVER_PROBE_INTERVAL_MS", 15_000)),
      recoveryProbes: Math.max(1, parseInteger("RPC_FAILOVER_RECOVERY_PROBES", 3)),
      maxHeadLagBlocks: failoverMaxHeadLag,
      recoveryMaxHeadLagBlocks: Math.min(failoverMaxHeadLag, failoverRecoveryLagRaw),
      lagTripProbes: Math.max(1, parseInteger("RPC_FAILOVER_LAG_TRIP_PROBES", 3)),
      primaryMaxRetries: Math.max(0, parseInteger("RPC_FAILOVER_PRIMARY_RETRIES", 2)),
    },
    chainId: Number.isNaN(chainId) ? undefined : chainId,
    port: parseInteger("PORT", 4000),
    apiWorkers: Math.max(1, parseInteger("API_WORKERS", 1)),
    apiRateLimitRpm: Math.max(0, parseInteger("API_RATE_LIMIT_RPM", 0)),
    apiRateLimitAuthedRpm: Math.max(
      0,
      parseInteger("API_RATE_LIMIT_AUTHED_RPM", API_RATE_LIMIT_AUTHED_RPM_DEFAULT),
    ),
    logLevel: parseLogLevel("info"),
    logPretty: parseBoolean("LOG_PRETTY", false),
    databasePath: optionalString("DATABASE_PATH") ?? "./data/nest.db",
    dexDbBackend: parseDexBackend(),
    dexDatabaseUrl: process.env.DEX_DATABASE_URL?.trim() || undefined,
    indexer: {
      pollIntervalMs: Math.max(500, parseInteger("POLL_INTERVAL_MS", 3000)),
      logChunkSize: Math.max(100, parseInteger("LOG_CHUNK_SIZE", 4000)),
      /**
       * Replay chunk for GapReplayer, deliberately MUCH smaller than
       * logChunkSize and separate from it.
       *
       * GapReplayer checks the live-lag gate once per chunk, so a gap smaller
       * than one chunk got exactly one check and then NO yield point for its
       * whole range. On 2026-08-24 a 1,223-block gap ran one ingestRange for
       * 35 minutes at 101% CPU; Node is single-threaded, so LogPoller never
       * ran and the DEX tail served 0 blocks/min for 31 minutes, peaking
       * 9,070 blocks behind. The skip-ahead valve could not save it — that
       * valve lives inside the poller loop that was not executing.
       *
       * Small enough that every real gap splits into several chunks (the
       * smallest pending gap on the box is ~1,100 blocks), which restores a
       * gate check between each and shrinks the per-call getLogs payload that
       * burned the CPU. NOT shared with live ingestion: lowering
       * LOG_CHUNK_SIZE would retune the live path too.
       */
      gapReplayChunkSize: Math.max(50, parseInteger("GAP_REPLAY_CHUNK_SIZE", 250)),
      backfillBlocks: Math.max(0, parseInteger("BACKFILL_BLOCKS", 50000)),
      // 40 blocks ≈ 4s behind head on this ~10 blk/s chain — real reorg
      // protection for the cost of barely-perceptible latency. The old default
      // of 2 (~200ms) was tuned for slow chains and left every ingested row
      // one shallow reorg away from being wrong.
      confirmations: Math.max(0, parseInteger("CONFIRMATIONS", 40)),
      timestampConcurrency: Math.max(1, parseInteger("TIMESTAMP_CONCURRENCY", 8)),
      rpcMaxConcurrency: rpcBudget.maxConcurrency,
      rpcMaxRps: rpcBudget.maxRps,
      // Not share-split: the ceiling was a global constant (24) before it became
      // tunable, and burst tolerance is a property of the endpoint, not a budget.
      rpcMaxBurst: Math.max(1, parseInteger("RPC_MAX_BURST", 24)),
      // 1 = JSON-RPC batching off (the long-standing pinned value). Benchmark
      // knob for the archive node only — see HttpChainClientOptions.batchMaxCount.
      rpcBatchMaxCount: Math.max(1, parseInteger("RPC_BATCH_MAX_COUNT", 1)),
      // Provider monthly cap for the dashboard usage projection. Dwellir
      // Developer = 25M responses/mo; set 0 (or RPC_MONTHLY_CAP=0) when on a
      // self-hosted node to hide the budget bar.
      rpcMonthlyCap: Math.max(0, parseInteger("RPC_MONTHLY_CAP", 25_000_000)),
      // 30s covers the slowest legitimate call (a full getLogs chunk ≈ 5s)
      // with 6x headroom while keeping a dead tunnel a 30s event, not a 300s
      // one (ethers' default). Floor of 1s guards against foot-gun values.
      rpcRequestTimeoutMs: Math.max(1_000, parseInteger("RPC_REQUEST_TIMEOUT_MS", 30_000)),
      swapRetentionHours: Math.max(0, parseInteger("SWAP_RETENTION_HOURS", 36)),
      candleRetentionDays: Math.max(0, parseInteger("CANDLE_RETENTION_DAYS", 90)),
      candleFineRetentionDays: Math.max(0, parseInteger("CANDLE_FINE_RETENTION_DAYS", 30)),
      hourlyStatsRetentionDays: Math.max(0, parseInteger("HOURLY_STATS_RETENTION_DAYS", 30)),
      // Lower defaults so the API stays responsive while indexing (SQLite +
      // sync better-sqlite3 share one Node thread with Express).
      backfillDispatchConcurrency: Math.max(1, parseInteger("BACKFILL_DISPATCH_CONCURRENCY", 8)),
      liveDispatchConcurrency: Math.max(1, parseInteger("LIVE_DISPATCH_CONCURRENCY", 4)),
      // Default raised 30s → 5min (2026-09-23): against ~1M pairs a single
      // refresh RUNS 3-5 minutes, so a 30s interval meant back-to-back grinds
      // that owned the indexer's event loop around the clock — the live tail
      // could never hold a sub-150 trough, the gap-replay gate never opened,
      // and the skip-ahead valve minted a new ~1,500-block gap every ~7
      // minutes forever. The interval must exceed the refresh duration; 5min
      // restores real idle windows between grinds. Retune (or restore) via
      // TOKEN_LISTING_REFRESH_MS once the LIST_BY_QUOTE_LIMIT saturation is
      // fixed properly (SQL-side aggregation or a listing-recency policy).
      tokenListingRefreshMs: Math.max(5000, parseInteger("TOKEN_LISTING_REFRESH_MS", 300000)),
    },
    monitor: {
      enabled: parseBoolean("MONITOR_ENABLED", true),
      port: parseInteger("MONITOR_PORT", 9090),
      // Bind to loopback by default so the dashboard is never exposed publicly.
      host: optionalString("MONITOR_HOST") ?? "127.0.0.1",
      ingestToken: optionalSecret("MONITOR_INGEST_TOKEN"),
      // Operator-friendly machine name for the fleet roster ("box B", "node
      // VM"). Per-BOX, so it lives in each box's .env; hostname when unset.
      boxLabel: optionalString("NEST_BOX_LABEL"),
      // Dashboard budget for Uniswap Trading API calls (match your key's plan).
      uniswapApiRpsLimit: Math.max(0, parseFloatEnv("UNISWAP_API_RPS_LIMIT", 6)),
      // Optional SELECT-only logins for the SQL console (see SqlConsole). Never
      // required: unset, a source's console statements run on a read-only,
      // rolled-back, destroyed session of the writer's own pool. Never logged.
      dexPgUrl: optionalString("MONITOR_DEX_PG_URL"),
      explorerPgUrl: optionalString("MONITOR_EXPLORER_PG_URL"),
    },
    treasury: {
      // Reuse the same addresses the swap widget uses for its fee/discount logic.
      address: parseAddressList("NEST_TREASURY_ADDRESS")[0],
      nestTokenAddress: parseAddressList("NEST_TOKEN_ADDRESS")[0],
      pollIntervalMs: Math.max(15_000, parseInteger("TREASURY_POLL_INTERVAL_MS", 45_000)),
    },
    dex: {
      factories,
      v3Factories,
      trustedFactories,
      poolProvenance,
      v3RefreshIntervalMs: Math.max(5000, parseInteger("V3_REFRESH_INTERVAL_MS", 20000)),
      v3RefreshMaxPools: Math.max(0, parseInteger("V3_REFRESH_MAX_POOLS", 200)),
      // V4 singleton PoolManagers (pools.trade et al). Empty = v4 ingestion
      // not constructed; V4_INGEST_DISABLED=1 kills it without unsetting the
      // documented address.
      v4PoolManagers: parseAddressList("DEX_V4_POOL_MANAGERS"),
      v4Disabled: parseBoolean("V4_INGEST_DISABLED", false),
      v4InitPrepassEnabled: parseBoolean("V4_INIT_PREPASS_ENABLED", true),
      // Refills v4 swaps dropped while their pool was unregistered (see
      // V4SwapReconciler). Inert unless v4 ingestion itself is on.
      v4SwapReconcile: {
        enabled: parseBoolean("V4_SWAP_RECONCILE_ENABLED", true),
        chunkBlocks: Math.max(100, parseInteger("V4_SWAP_RECONCILE_CHUNK_BLOCKS", 2_000)),
        intervalMs: Math.max(60_000, parseInteger("V4_SWAP_RECONCILE_INTERVAL_MS", 900_000)),
        trailingBlocks: Math.max(0, parseInteger("V4_SWAP_RECONCILE_TRAILING_BLOCKS", 0)),
      },
      wrappedNative,
      stablecoins: parseAddressList("STABLECOIN_ADDRESSES"),
      minLiquidityNative: Math.max(0, parseFloatEnv("MIN_LIQUIDITY_NATIVE", 0.001)),
      minMarketCapLiquidityUsd: Math.max(0, parseFloatEnv("MIN_MARKET_CAP_LIQUIDITY_USD", 1000)),
      maxMarketCapUsd: Math.max(0, parseFloatEnv("MAX_MARKET_CAP_USD", 1e15)),
      // Default to WETH-only listings; if a whitelist is provided use it, else
      // fall back to the wrapped native token.
      listedQuotes: (() => {
        const list = parseAddressList("LIST_QUOTE_WHITELIST");
        return list.length > 0 ? list : wrappedNative ? [wrappedNative] : [];
      })(),
      excludeStableBases: parseBoolean("EXCLUDE_STABLE_BASES", true),
      minListingLiquidityUsd: Math.max(0, parseFloatEnv("MIN_LISTING_LIQUIDITY_USD", 50)),
    },
    // Global Top Traders board (verified clamp-PnL). Floors keep the board
    // honest and are printed on the page — change them deliberately.
    traderBoard: {
      refreshMs: Math.max(60_000, parseInteger("TRADER_BOARD_REFRESH_MS", 600_000)),
      minTrades: Math.max(1, parseInteger("TRADER_BOARD_MIN_TRADES", 5)),
      minVolumeUsd: Math.max(0, parseFloatEnv("TRADER_BOARD_MIN_VOLUME_USD", 500)),
    },
    launch: {
      factories: parseAddressList("LAUNCH_FACTORY_ADDRESS"),
      launchpadUrl: optionalString("LAUNCHPAD_URL") ?? "https://fun.noxa.fi/rh",
      graduationTargetNative: parseFloatEnv("LAUNCH_GRADUATION_TARGET_ETH", 4.2),
      lookbackBlocks: Math.max(0, parseInteger("LAUNCH_LOOKBACK_BLOCKS", 2_000_000)),
      // Kill switch for pair-discovery launch synthesis (instant-pool pads).
      synthDisabled: parseBoolean("LAUNCHPAD_SYNTH_DISABLED", false),
    },
    dexscreenerLogoFallback: parseBoolean("DEXSCREENER_LOGO_FALLBACK", false),
    dexscreenerChainId: optionalString("DEXSCREENER_CHAIN_ID") ?? "robinhood",
    tokenMetadataSweep: parseBoolean("TOKEN_METADATA_SWEEP", false),
    openseaApiKey: optionalString("OPENSEA_API_KEY") ?? null,
    openseaChainSlug: optionalString("OPENSEA_CHAIN_SLUG") ?? "robinhood",
    reconnect: {
      baseDelayMs: Math.max(100, parseInteger("RECONNECT_BASE_DELAY_MS", 1000)),
      maxDelayMs: Math.max(1000, parseInteger("RECONNECT_MAX_DELAY_MS", 30000)),
      maxRetries: Math.max(0, parseInteger("RECONNECT_MAX_RETRIES", 0)),
      readyTimeoutMs: Math.max(1000, parseInteger("CONNECT_READY_TIMEOUT_MS", 15000)),
    },
    explorer: {
      enabled: parseBoolean("EXPLORER_ENABLED", true),
      coreIndexerEnabled: parseBoolean("EXPLORER_CORE_INDEXER_ENABLED", false),
      internalTracesEnabled: parseBoolean("EXPLORER_INTERNAL_TRACES_ENABLED", false),
      // ON by default: NFTs are a first-party feature (live ERC-721 decode +
      // log-derived backfill + wallet/collection endpoints). Kept as a kill
      // switch — false stops NFT writes, the backfiller and the endpoints.
      nftEnabled: parseBoolean("EXPLORER_NFT_ENABLED", true),
      // OFF by default: NFT market Stage A (sales tape, stats, market API)
      // ships dark and is enabled deliberately per deployment.
      nftMarketEnabled: parseBoolean("EXPLORER_NFT_MARKET_ENABLED", false),
      readContractEnabled: parseBoolean("EXPLORER_READ_CONTRACT_ENABLED", false),
      writeContractEnabled: parseBoolean("EXPLORER_WRITE_CONTRACT_ENABLED", false),
      nativeSymbol: optionalString("NATIVE_CURRENCY_SYMBOL") ?? "ETH",
      backfillBlocks: Math.max(0, parseInteger("EXPLORER_BACKFILL_BLOCKS", 2000)),
      historyBackfillBlocks: Math.max(0, parseInteger("EXPLORER_HISTORY_BACKFILL_BLOCKS", 0)),
      maxBlocksPerTick: Math.max(1, parseInteger("EXPLORER_MAX_BLOCKS_PER_TICK", 4)),
      receiptConcurrency: Math.max(1, parseInteger("EXPLORER_RECEIPT_CONCURRENCY", 4)),
      blockConcurrency: Math.max(1, parseInteger("EXPLORER_BLOCK_CONCURRENCY", 6)),
      maxLagBlocks: Math.max(0, parseInteger("EXPLORER_MAX_LAG_BLOCKS", 0)),
      resolveBytecode: parseBoolean("EXPLORER_RESOLVE_BYTECODE", true),
      maxGraphNodes: Math.max(10, parseInteger("EXPLORER_MAX_GRAPH_NODES", 150)),
      relIntervalMs: Math.max(2000, parseInteger("EXPLORER_REL_INTERVAL_MS", 15000)),
      relChunkBlocks: Math.max(1, parseInteger("EXPLORER_REL_CHUNK_BLOCKS", 500)),
      liveReceipts: parseBoolean("EXPLORER_LIVE_RECEIPTS", false),
      healFallbackRpcUrl: explorerHealFallbackRpcUrl,
      receiptBackfillEnabled: parseBoolean("EXPLORER_RECEIPT_BACKFILL_ENABLED", true),
      receiptBackfillBatchBlocks: Math.max(1, parseInteger("EXPLORER_RECEIPT_BACKFILL_BATCH", 6)),
      receiptBackfillConcurrency: Math.max(1, parseInteger("EXPLORER_RECEIPT_BACKFILL_CONCURRENCY", 3)),
      receiptBackfillIntervalMs: Math.max(50, parseInteger("EXPLORER_RECEIPT_BACKFILL_INTERVAL_MS", 500)),
      receiptBackfillMaxLagBlocks: Math.max(0, parseInteger("EXPLORER_RECEIPT_BACKFILL_MAX_LAG", 5000)),
      addressBackfillEnabled: parseBoolean("EXPLORER_ADDRESS_BACKFILL_ENABLED", true),
      explorerApiUrl: optionalString("EXPLORER_API_URL"),
      explorerApiKey: optionalString("EXPLORER_API_KEY"),
      addressBackfillMaxTxs: Math.max(10, parseInteger("EXPLORER_ADDRESS_BACKFILL_MAX_TXS", 200)),
      addressBackfillMaxBlocks: Math.max(1, parseInteger("EXPLORER_ADDRESS_BACKFILL_MAX_BLOCKS", 120)),
      addressBackfillConcurrency: Math.max(1, parseInteger("EXPLORER_ADDRESS_BACKFILL_CONCURRENCY", 3)),
      dbBackend: parseExplorerBackend(),
      databaseUrl: process.env.EXPLORER_DATABASE_URL?.trim() || undefined,
      // OFF by default (0): retention is an operational decision — the pruner
      // is wired everywhere but deletes nothing until a window is set.
      retentionDays: Math.max(0, parseInteger("EXPLORER_RETENTION_DAYS", 0)),
      txRetentionMultiplier: Math.max(1, parseFloatEnv("EXPLORER_TX_RETENTION_MULTIPLIER", 2)),
      pruneBatchRows: Math.max(1000, parseInteger("EXPLORER_PRUNE_BATCH_ROWS", 50000)),
      // Min-clamped: each pass drains the backlog anyway, so a tighter timer
      // only adds no-op wakeups against the write path.
      pruneIntervalMs: Math.max(5000, parseInteger("EXPLORER_PRUNE_INTERVAL_MS", 30000)),
      // OFF by default: the operator override for the guarded token_balances
      // reseed (ExplorerConfig.allowBalanceReseed).
      allowBalanceReseed: parseBoolean("EXPLORER_ALLOW_BALANCE_RESEED", false),
      partitionManager: {
        // ON by default: an emergency-only kill switch, because it also stops
        // create-ahead (the manager then observes and reports, no DDL).
        enabled: parseBoolean("EXPLORER_PARTITION_MANAGER_ENABLED", true),
        ahead: Math.min(12, Math.max(1, parseInteger("EXPLORER_PARTITION_AHEAD", 3))),
        tickMs: Math.max(30_000, parseInteger("EXPLORER_PARTITION_TICK_MS", 300_000)),
        retireWindowUtc: partitionRetireWindow,
        consumerHoldHours: Math.max(0, parseInteger("EXPLORER_PARTITION_CONSUMER_HOLD_HOURS", 72)),
        // Test-only leaf width; the manager honours it on a *_rehearsal database only.
        testBlocks: partitionTestBlocks > 0 ? partitionTestBlocks : undefined,
      },
    },
    alerts: {
      // ON BY DEFAULT: the subsystem has a consumer again. The Alerts Center
      // keeps its browser-local UI, but its three condition types now map onto
      // server-side rules (TOKEN_PRICE_CROSS / TOKEN_PCT_MOVE / TOKEN_VOLUME),
      // so alerts fire with the tab closed — which is the entire point and the
      // one thing a browser engine can never do. Still inert without
      // EXPLORER_DB_BACKEND=postgres: the alerts tables ride the explorer store,
      // and Application warns and stays off when it is absent.
      enabled: parseBoolean("ALERTS_ENABLED", true),
      maxRulesPerOwner: Math.max(1, parseInteger("ALERTS_MAX_RULES_PER_OWNER", 30)),
      // Min-clamped: the evaluator tails watermarks with zero RPC, but each tick
      // still scans indexed rows — never let it spin tighter than 1s.
      pollIntervalMs: Math.max(1000, parseInteger("ALERTS_POLL_MS", 4000)),
      batchBlocks: Math.max(1, parseInteger("ALERTS_BATCH_BLOCKS", 600)),
      // Snapshot conditions read the token_listings rollup, rebuilt every
      // TOKEN_LISTING_REFRESH_MS (30s default) — polling it at the block cadence
      // would be pure load for identical numbers. Min-clamped to 5s.
      snapshotPollMs: Math.max(5000, parseInteger("ALERTS_SNAPSHOT_POLL_MS", 30000)),
      cooldownFloorSec: Math.max(0, parseInteger("ALERTS_COOLDOWN_FLOOR_SEC", 10)),
      ownerFiresPerMin: Math.max(1, parseInteger("ALERTS_OWNER_FIRES_PER_MIN", 10)),
      retentionPerOwner: Math.max(0, parseInteger("ALERTS_RETENTION_PER_OWNER", 500)),
      retentionDays: Math.max(0, parseInteger("ALERTS_RETENTION_DAYS", 30)),
      emailEnabled: parseBoolean("ALERTS_EMAIL_ENABLED", false),
      emailProviderUrl: optionalString("ALERTS_EMAIL_PROVIDER_URL"),
      emailProviderKey: optionalString("ALERTS_EMAIL_PROVIDER_KEY"),
      smsEnabled: parseBoolean("ALERTS_SMS_ENABLED", false),
      smsProviderUrl: optionalString("ALERTS_SMS_PROVIDER_URL"),
      smsProviderKey: optionalString("ALERTS_SMS_PROVIDER_KEY"),
      // OFF by default, each: a message on someone's phone is the product's
      // loudest act, so a channel goes live by an explicit flip per box.
      telegramEnabled: parseBoolean("ALERTS_TELEGRAM_ENABLED", false),
      telegramBotToken: optionalString("ALERTS_TELEGRAM_BOT_TOKEN"),
      telegramBotUsername:
        telegramUsernameRaw && TELEGRAM_BOT_USERNAME_RE.test(telegramUsernameRaw)
          ? telegramUsernameRaw
          : undefined,
      // Owner ruling U7 default: 10 minutes.
      telegramLinkTtlSec: Math.min(3600, Math.max(60, parseInteger("ALERTS_TELEGRAM_LINK_TTL_SEC", 600))),
      discordEnabled: parseBoolean("ALERTS_DISCORD_ENABLED", false),
      discordUsername:
        discordUsernameRaw && isValidDiscordUsername(discordUsernameRaw)
          ? discordUsernameRaw
          : ALERTS_DISCORD_USERNAME_DEFAULT,
      discordAvatarUrl: isHttpsUrl(discordAvatarRaw) ? discordAvatarRaw : undefined,
      // Owner ruling U7 defaults from here down: 300/min box-wide, 600s age
      // gate, 60 messages/hour/wallet, suspend after 24 straight failures.
      discordGlobalPerMin: Math.max(1, parseInteger("ALERTS_DISCORD_GLOBAL_PER_MIN", 300)),
      contactKey: optionalString("ALERTS_CONTACT_KEY"),
      contactKeyPrev: optionalString("ALERTS_CONTACT_KEY_PREV"),
      externalMaxAgeSec: Math.max(1, parseInteger("ALERTS_EXTERNAL_MAX_AGE_SEC", 600)),
      externalPerOwnerPerHour: Math.max(1, parseInteger("ALERTS_EXTERNAL_PER_OWNER_PER_HOUR", 60)),
      externalSuspendAfterFails: Math.max(1, parseInteger("ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS", 24)),
      externalDryRun: parseBoolean("ALERTS_EXTERNAL_DRY_RUN", false),
      publicBaseUrl: parsePublicBaseUrl(publicBaseRaw),
    },
    opsNotify: {
      // OFF by default: a page is a real interruption to a real person, so the
      // destination must be an explicit decision on the box that runs the
      // indexer role (the notifier lives beside the monitor, nowhere else).
      enabled: parseBoolean("OPS_NOTIFY_ENABLED", false),
      webhookUrl: optionalString("OPS_NOTIFY_WEBHOOK_URL"),
      format: parseOpsNotifyFormat(),
      telegramChatId: optionalString("OPS_NOTIFY_TELEGRAM_CHAT_ID"),
      // Min-clamped: 0 would re-page a persisting critical every pass.
      remindHours: Math.max(1, parseInteger("OPS_NOTIFY_REMIND_HOURS", 24)),
      heartbeatUrl: optionalString("OPS_NOTIFY_HEARTBEAT_URL"),
      // Dedicated channels, so env alone can page Discord AND Telegram at once.
      discordWebhookUrl: optionalString("OPS_NOTIFY_DISCORD_WEBHOOK_URL"),
      telegramBotToken: optionalString("OPS_NOTIFY_TELEGRAM_BOT_TOKEN"),
      // Seals the secrets the :9090 dashboard stores; derived from
      // MONITOR_INGEST_TOKEN when unset, so a token rotation would force
      // re-entry — set a dedicated key to avoid that.
      configKey: optionalString("OPS_NOTIFY_CONFIG_KEY"),
      configKeyPrev: optionalString("OPS_NOTIFY_CONFIG_KEY_PREV"),
    },
  };

  // TRIPWIRE (2026-08-12 incident): the fast-forward valve parks the watermark
  // at head - EXPLORER_BACKFILL_BLOCKS. If that landing point still trips the
  // valve (maxLagBlocks <= backfillBlocks, plus the head advancing during the
  // poll), EVERY poll re-jumps: planLiveWindow never returns a window, zero
  // rows land, and every health surface stays green because the watermark
  // dutifully rides head - backfillBlocks. This exact configuration
  // (EXPLORER_MAX_LAG_BLOCKS=5000, EXPLORER_BACKFILL_BLOCKS=5000) froze
  // production explorer ingestion for ~a day. A process that cannot make
  // forward progress must not start — so this is a THROW, not a warning.
  if (
    config.explorer.coreIndexerEnabled &&
    config.explorer.maxLagBlocks > 0 &&
    config.explorer.maxLagBlocks <=
      config.explorer.backfillBlocks + EXPLORER_LAG_SAFETY_MARGIN_BLOCKS
  ) {
    throw new Error(
      `EXPLORER_MAX_LAG_BLOCKS (${config.explorer.maxLagBlocks}) must be 0 (valve disabled) or ` +
        `greater than EXPLORER_BACKFILL_BLOCKS (${config.explorer.backfillBlocks}) + ` +
        `${EXPLORER_LAG_SAFETY_MARGIN_BLOCKS} (safety margin). The fast-forward jump lands the ` +
        "watermark exactly backfillBlocks behind head; if that still exceeds maxLagBlocks the " +
        "indexer re-jumps on every poll, ingests NOTHING, and looks healthy while doing it " +
        "(the watermark keeps riding head - backfillBlocks). This jump-loop froze production " +
        "on 2026-08-12 — refusing to start with a configuration that cannot make forward progress.",
    );
  }

  if (config.monitor.enabled && config.monitor.port === config.port) {
    warnings.push(
      `MONITOR_PORT (${config.monitor.port}) must differ from the API PORT — ` +
        "disable one or change MONITOR_PORT.",
    );
  }

  const monitorLoopback = ["127.0.0.1", "localhost", "::1"].includes(config.monitor.host);
  if (config.monitor.enabled && !monitorLoopback && !config.monitor.ingestToken) {
    warnings.push(
      `MONITOR_HOST is "${config.monitor.host}" (not loopback) but MONITOR_INGEST_TOKEN is unset — ` +
        "the swap-events ingest endpoint would accept unauthenticated writes. Set a token.",
    );
  }

  // A channel switched on without credentials cannot deliver; the dispatcher
  // treats it as disabled rather than guessing (the no-treasury⇒NO_FEE pattern),
  // so surface the misconfiguration at boot instead of silently dropping sends.
  if (config.alerts.emailEnabled && (!config.alerts.emailProviderUrl || !config.alerts.emailProviderKey)) {
    warnings.push(
      "ALERTS_EMAIL_ENABLED is set but ALERTS_EMAIL_PROVIDER_URL/ALERTS_EMAIL_PROVIDER_KEY are not — " +
        "the email channel will report disabled and deliver nothing.",
    );
  }
  if (config.alerts.smsEnabled && (!config.alerts.smsProviderUrl || !config.alerts.smsProviderKey)) {
    warnings.push(
      "ALERTS_SMS_ENABLED is set but ALERTS_SMS_PROVIDER_URL/ALERTS_SMS_PROVIDER_KEY are not — " +
        "the SMS channel will report disabled and deliver nothing.",
    );
  }

  // Telegram/Discord: same rule, per role — ONE line per channel naming every
  // variable this role lacks. Names only: the token and the key are secrets.
  const external = resolveExternalChannels(config.alerts, role);
  const channelFlags = [
    ["TELEGRAM", "Telegram", "ALERTS_TELEGRAM_ENABLED"],
    ["DISCORD", "Discord", "ALERTS_DISCORD_ENABLED"],
  ] as const;
  for (const [channel, label, flag] of channelFlags) {
    const { enabled, missing } = external[channel];
    if (!enabled || missing.length === 0) continue;
    const names = missing.join(" and ");
    const keyHint = missing.includes("ALERTS_CONTACT_KEY")
      ? " ALERTS_CONTACT_KEY must be 32 random bytes, base64-encoded."
      : "";
    warnings.push(
      `${flag} is set but ${names} ${missing.length === 1 ? "is" : "are"} missing or malformed on the ` +
        `${role} role — the ${label} channel reports unavailable and delivers nothing.${keyHint}`,
    );
  }
  const alerts = config.alerts;
  if (alerts.discordEnabled) {
    if (discordUsernameRaw && alerts.discordUsername !== discordUsernameRaw) {
      warnings.push(
        'ALERTS_DISCORD_USERNAME is not a name Discord accepts (1-80 characters, no "discord" or "clyde") — ' +
          `posting as "${ALERTS_DISCORD_USERNAME_DEFAULT}".`,
      );
    }
    if (discordAvatarRaw && !alerts.discordAvatarUrl) {
      warnings.push(
        "ALERTS_DISCORD_AVATAR_URL is not an absolute https URL — Discord messages keep the webhook's own avatar.",
      );
    }
    if (alerts.contactKeyPrev && !decodeSecretBoxKey(alerts.contactKeyPrev)) {
      warnings.push("ALERTS_CONTACT_KEY_PREV is set but is not 32 bytes of base64 — ignored.");
    }
  }
  const rendersExternal = role === "explorer" || role === "all";
  if (rendersExternal && (alerts.telegramEnabled || alerts.discordEnabled) && !alerts.publicBaseUrl) {
    warnings.push(
      publicBaseRaw
        ? "ALERTS_PUBLIC_BASE_URL is not an absolute http(s) URL without a query or fragment — " +
            "external alert messages will carry no link to Nest."
        : "ALERTS_PUBLIC_BASE_URL is not set — external alert messages will carry no link to Nest.",
    );
  }

  // Ops pages follow the same refuse-to-guess rule: any gap between "enabled"
  // and "deliverable" is a boot warning and the notifier builds with no
  // transport (reports disabled, pages nobody). Warnings name variables only —
  // the webhook URL is a secret and never appears in a log line.
  const ops = config.opsNotify;
  if (ops.enabled) {
    const hasDedicatedChannel = Boolean(ops.discordWebhookUrl || ops.telegramBotToken);
    // With a dedicated channel set, the OPS_NOTIFY_WEBHOOK_URL leg is optional
    // and only a half-set leg is worth a warning.
    const webhookLegInUse = !hasDedicatedChannel || ops.webhookUrl !== undefined || ops.format !== undefined;
    if (webhookLegInUse) {
      const needsUrl = ops.format !== "log";
      if (needsUrl && !ops.webhookUrl) {
        warnings.push(
          "OPS_NOTIFY_ENABLED is set but OPS_NOTIFY_WEBHOOK_URL is not — ops pages will not be delivered.",
        );
      }
      if (!ops.format) {
        warnings.push(
          "OPS_NOTIFY_ENABLED is set but OPS_NOTIFY_FORMAT is missing or unrecognised — it must be one of " +
            "discord|slack|telegram|ntfy|generic|log; ops pages will not be delivered.",
        );
      }
      if (ops.format === "telegram" && !ops.telegramChatId) {
        warnings.push(
          "OPS_NOTIFY_FORMAT is telegram but OPS_NOTIFY_TELEGRAM_CHAT_ID is not set — " +
            "ops pages will not be delivered.",
        );
      }
      if (needsUrl && ops.webhookUrl && !isHttpUrl(ops.webhookUrl)) {
        warnings.push(
          "OPS_NOTIFY_WEBHOOK_URL is not an absolute http(s) URL — ops pages will not be delivered.",
        );
      }
    }
    if (ops.format === "log" && hasDedicatedChannel) {
      warnings.push(
        "OPS_NOTIFY_FORMAT is log (dry run) — OPS_NOTIFY_DISCORD_WEBHOOK_URL and OPS_NOTIFY_TELEGRAM_BOT_TOKEN " +
          "are ignored while it is set; nothing leaves the box.",
      );
    }
    if (ops.discordWebhookUrl && !parseDiscordWebhookUrl(ops.discordWebhookUrl)) {
      warnings.push(
        "OPS_NOTIFY_DISCORD_WEBHOOK_URL is not a Discord webhook URL " +
          "(https://discord.com/api/webhooks/<id>/<token>) — that channel is skipped.",
      );
    }
    if (ops.telegramBotToken) {
      if (!parseTelegramBotToken(ops.telegramBotToken)) {
        warnings.push(
          "OPS_NOTIFY_TELEGRAM_BOT_TOKEN is not a BotFather token (<bot id>:<secret>) — that channel is skipped.",
        );
      }
      if (!ops.telegramChatId) {
        warnings.push(
          "OPS_NOTIFY_TELEGRAM_BOT_TOKEN is set but OPS_NOTIFY_TELEGRAM_CHAT_ID is not — that channel is skipped.",
        );
      } else if (!TELEGRAM_CHAT_ID_RE.test(ops.telegramChatId)) {
        warnings.push(
          "OPS_NOTIFY_TELEGRAM_CHAT_ID is not a numeric chat id — the OPS_NOTIFY_TELEGRAM_BOT_TOKEN channel is skipped.",
        );
      }
    }
    if (ops.heartbeatUrl && !isHttpUrl(ops.heartbeatUrl)) {
      warnings.push(
        "OPS_NOTIFY_HEARTBEAT_URL is not an absolute http(s) URL — the dead-man ping is disabled.",
      );
    }
  }
  // Independent of OPS_NOTIFY_ENABLED: the dashboard store reads these keys.
  if (ops.configKey && !decodeSecretBoxKey(ops.configKey)) {
    warnings.push(
      "OPS_NOTIFY_CONFIG_KEY is set but is not 32 bytes of base64 — the dashboard refuses to store ops-notify " +
        "secrets (it does not fall back to MONITOR_INGEST_TOKEN while this is set).",
    );
  }
  if (ops.configKeyPrev && !decodeSecretBoxKey(ops.configKeyPrev)) {
    warnings.push("OPS_NOTIFY_CONFIG_KEY_PREV is set but is not 32 bytes of base64 — it is ignored.");
  }

  // API_CORS_ORIGINS naming browser origins is the one signal we have that :PORT
  // is reached from beyond this host — the API has no bind-host setting to check.
  // Both settings are parsed in ApiServer; only their presence matters here.
  const servesApi = role === "all" || role === "api";
  const apiCorsOrigins = optionalString("API_CORS_ORIGINS");
  if (servesApi && apiCorsOrigins) {
    if (optionalString("API_AUTH_TOKEN")) {
      warnings.push(
        "API_AUTH_TOKEN and API_CORS_ORIGINS are both set — a browser cannot attach a server-side " +
          `secret, so browser reads from "${apiCorsOrigins}" will get 401s. The token gates ` +
          "server-to-server callers.",
      );
    } else {
      warnings.push(
        `API_CORS_ORIGINS is "${apiCorsOrigins}", so port ${config.port} is reached from beyond this ` +
          "host, but API_AUTH_TOKEN is unset — anything that can reach it reads the API directly, " +
          "bypassing the rate limits and caches the web app puts in front of it.",
      );
    }
  }

  return { config, warnings };
}
