import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveExternalChannels } from "../alerts/externalChannels";
import { LAUNCHPADS } from "../launchpads/registry";
import {
  ALERTS_DISCORD_USERNAME_DEFAULT,
  API_RATE_LIMIT_AUTHED_RPM_DEFAULT,
  MIN_SHARED_SECRET_LENGTH,
  loadConfig,
} from "./env";

/**
 * Every env var these tests touch. Each is snapshotted on first write and
 * restored after each test, so this file leaves process.env exactly as found.
 */
const TOUCHED = [
  "RPC_URL",
  "RPC_FALLBACK_URL",
  "RPC_FALLBACK_MAX_RPS",
  "RPC_FALLBACK_MAX_CONCURRENCY",
  "RPC_FAILOVER_MAX_HEAD_LAG",
  "RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG",
  "RPC_FAILOVER_LAG_TRIP_PROBES",
  "RPC_FAILOVER_RECOVERY_PROBES",
  "RPC_FAILOVER_PROBE_INTERVAL_MS",
  "CHAIN_ID",
  "WRAPPED_NATIVE_ADDRESS",
  "NEST_ROLE",
  "RPC_MAX_RPS",
  "RPC_MAX_CONCURRENCY",
  "RPC_MAX_BURST",
  "RPC_BATCH_MAX_COUNT",
  "RPC_BUDGET_SHARE_EXPLORER",
  "RPC_BUDGET_SHARE_INDEXER",
  "RPC_BUDGET_SHARE_API",
  "EXPLORER_LIVE_RECEIPTS",
  "EXPLORER_HEAL_FALLBACK_RPC_URL",
  "EXPLORER_CORE_INDEXER_ENABLED",
  "EXPLORER_MAX_LAG_BLOCKS",
  "EXPLORER_BACKFILL_BLOCKS",
  "EXPLORER_RETENTION_DAYS",
  "EXPLORER_TX_RETENTION_MULTIPLIER",
  "EXPLORER_PRUNE_BATCH_ROWS",
  "EXPLORER_PRUNE_INTERVAL_MS",
  "EXPLORER_PARTITION_MANAGER_ENABLED",
  "EXPLORER_PARTITION_AHEAD",
  "EXPLORER_PARTITION_TICK_MS",
  "EXPLORER_PARTITION_RETIRE_WINDOW_UTC",
  "EXPLORER_PARTITION_CONSUMER_HOLD_HOURS",
  "EXPLORER_PARTITION_TEST_BLOCKS",
  "LOG_CHUNK_SIZE",
  "CONFIRMATIONS",
  "MAX_MARKET_CAP_USD",
  "V4_INIT_PREPASS_ENABLED",
  "OPS_NOTIFY_ENABLED",
  "OPS_NOTIFY_WEBHOOK_URL",
  "OPS_NOTIFY_FORMAT",
  "OPS_NOTIFY_TELEGRAM_CHAT_ID",
  "OPS_NOTIFY_REMIND_HOURS",
  "OPS_NOTIFY_HEARTBEAT_URL",
  "OPS_NOTIFY_DISCORD_WEBHOOK_URL",
  "OPS_NOTIFY_TELEGRAM_BOT_TOKEN",
  "OPS_NOTIFY_CONFIG_KEY",
  "OPS_NOTIFY_CONFIG_KEY_PREV",
  "MONITOR_INGEST_TOKEN",
  "MONITOR_DEX_PG_URL",
  "MONITOR_EXPLORER_PG_URL",
  "ALERTS_TELEGRAM_ENABLED",
  "ALERTS_TELEGRAM_BOT_TOKEN",
  "ALERTS_TELEGRAM_BOT_USERNAME",
  "ALERTS_TELEGRAM_LINK_TTL_SEC",
  "ALERTS_DISCORD_ENABLED",
  "ALERTS_DISCORD_USERNAME",
  "ALERTS_DISCORD_AVATAR_URL",
  "ALERTS_DISCORD_GLOBAL_PER_MIN",
  "ALERTS_CONTACT_KEY",
  "ALERTS_CONTACT_KEY_PREV",
  "ALERTS_EXTERNAL_MAX_AGE_SEC",
  "ALERTS_EXTERNAL_PER_OWNER_PER_HOUR",
  "ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS",
  "ALERTS_EXTERNAL_DRY_RUN",
  "ALERTS_PUBLIC_BASE_URL",
  "V4_SWAP_RECONCILE_ENABLED",
  "V4_SWAP_RECONCILE_CHUNK_BLOCKS",
  "V4_SWAP_RECONCILE_INTERVAL_MS",
  "V4_SWAP_RECONCILE_TRAILING_BLOCKS",
  "TOKEN_METADATA_SWEEP",
  "API_RATE_LIMIT_RPM",
  "API_RATE_LIMIT_AUTHED_RPM",
  "DEX_FACTORY_ADDRESSES",
  "DEX_V3_FACTORY_ADDRESSES",
  "DEX_TRUSTED_FACTORY_ADDRESSES",
  "DEX_POOL_PROVENANCE",
] as const;

const saved = new Map<string, string | undefined>();

/**
 * Pin every touched var, then apply per-test overrides. The empty string reads
 * as "unset" to every parser (so defaults are exercised) while still COUNTING
 * as set to dotenv — which loadConfig invokes — so values from a developer's
 * real backend/.env can never leak into these assertions.
 */
function setEnv(overrides: Record<string, string> = {}): void {
  const base: Record<string, string> = {
    RPC_URL: "http://127.0.0.1:8547",
    RPC_FALLBACK_URL: "",
    RPC_FALLBACK_MAX_RPS: "",
    RPC_FALLBACK_MAX_CONCURRENCY: "",
    RPC_FAILOVER_MAX_HEAD_LAG: "",
    RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG: "",
    RPC_FAILOVER_LAG_TRIP_PROBES: "",
    RPC_FAILOVER_RECOVERY_PROBES: "",
    RPC_FAILOVER_PROBE_INTERVAL_MS: "",
    CHAIN_ID: "4663",
    WRAPPED_NATIVE_ADDRESS: "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
    NEST_ROLE: "all",
    RPC_MAX_RPS: "",
    RPC_MAX_CONCURRENCY: "",
    RPC_MAX_BURST: "",
    RPC_BATCH_MAX_COUNT: "",
    RPC_BUDGET_SHARE_EXPLORER: "",
    RPC_BUDGET_SHARE_INDEXER: "",
    RPC_BUDGET_SHARE_API: "",
    EXPLORER_LIVE_RECEIPTS: "",
    EXPLORER_HEAL_FALLBACK_RPC_URL: "",
    EXPLORER_CORE_INDEXER_ENABLED: "",
    EXPLORER_MAX_LAG_BLOCKS: "",
    EXPLORER_BACKFILL_BLOCKS: "",
    EXPLORER_RETENTION_DAYS: "",
    EXPLORER_TX_RETENTION_MULTIPLIER: "",
    EXPLORER_PRUNE_BATCH_ROWS: "",
    EXPLORER_PRUNE_INTERVAL_MS: "",
    EXPLORER_PARTITION_MANAGER_ENABLED: "",
    EXPLORER_PARTITION_AHEAD: "",
    EXPLORER_PARTITION_TICK_MS: "",
    EXPLORER_PARTITION_RETIRE_WINDOW_UTC: "",
    EXPLORER_PARTITION_CONSUMER_HOLD_HOURS: "",
    EXPLORER_PARTITION_TEST_BLOCKS: "",
    LOG_CHUNK_SIZE: "",
    CONFIRMATIONS: "",
    MAX_MARKET_CAP_USD: "",
    V4_INIT_PREPASS_ENABLED: "",
    OPS_NOTIFY_ENABLED: "",
    OPS_NOTIFY_WEBHOOK_URL: "",
    OPS_NOTIFY_FORMAT: "",
    OPS_NOTIFY_TELEGRAM_CHAT_ID: "",
    OPS_NOTIFY_REMIND_HOURS: "",
    OPS_NOTIFY_HEARTBEAT_URL: "",
    OPS_NOTIFY_DISCORD_WEBHOOK_URL: "",
    OPS_NOTIFY_TELEGRAM_BOT_TOKEN: "",
    OPS_NOTIFY_CONFIG_KEY: "",
    OPS_NOTIFY_CONFIG_KEY_PREV: "",
    MONITOR_INGEST_TOKEN: "",
    MONITOR_DEX_PG_URL: "",
    MONITOR_EXPLORER_PG_URL: "",
    ALERTS_TELEGRAM_ENABLED: "",
    ALERTS_TELEGRAM_BOT_TOKEN: "",
    ALERTS_TELEGRAM_BOT_USERNAME: "",
    ALERTS_TELEGRAM_LINK_TTL_SEC: "",
    ALERTS_DISCORD_ENABLED: "",
    ALERTS_DISCORD_USERNAME: "",
    ALERTS_DISCORD_AVATAR_URL: "",
    ALERTS_DISCORD_GLOBAL_PER_MIN: "",
    ALERTS_CONTACT_KEY: "",
    ALERTS_CONTACT_KEY_PREV: "",
    ALERTS_EXTERNAL_MAX_AGE_SEC: "",
    ALERTS_EXTERNAL_PER_OWNER_PER_HOUR: "",
    ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS: "",
    ALERTS_EXTERNAL_DRY_RUN: "",
    ALERTS_PUBLIC_BASE_URL: "",
    V4_SWAP_RECONCILE_ENABLED: "",
    V4_SWAP_RECONCILE_CHUNK_BLOCKS: "",
    V4_SWAP_RECONCILE_INTERVAL_MS: "",
    V4_SWAP_RECONCILE_TRAILING_BLOCKS: "",
    TOKEN_METADATA_SWEEP: "",
    API_RATE_LIMIT_RPM: "",
    API_RATE_LIMIT_AUTHED_RPM: "",
    DEX_FACTORY_ADDRESSES: "",
    DEX_V3_FACTORY_ADDRESSES: "",
    DEX_TRUSTED_FACTORY_ADDRESSES: "",
    DEX_POOL_PROVENANCE: "",
    ...overrides,
  };
  for (const key of TOUCHED) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    process.env[key] = base[key];
  }
}

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe("RPC budget resolution (loadConfig)", () => {
  it("passes RPC_MAX_RPS=0 through unclamped — unpaced mode, not 1 rps", () => {
    setEnv({ RPC_MAX_RPS: "0" });
    const { config } = loadConfig();
    expect(config.indexer.rpcMaxRps).toBe(0);
    // Concurrency stays the (floored) governor when pacing is off.
    expect(config.indexer.rpcMaxConcurrency).toBeGreaterThanOrEqual(1);
  });

  it("does not apply role shares to 0 — a share of 'off' is still 'off'", () => {
    setEnv({ RPC_MAX_RPS: "0", NEST_ROLE: "explorer" });
    const { config } = loadConfig();
    expect(config.indexer.rpcMaxRps).toBe(0);
  });

  it("still splits a positive budget by role share", () => {
    setEnv({ RPC_MAX_RPS: "100", RPC_MAX_CONCURRENCY: "20", NEST_ROLE: "explorer" });
    const { config } = loadConfig();
    // Default explorer share is 0.7.
    expect(config.indexer.rpcMaxRps).toBe(70);
    expect(config.indexer.rpcMaxConcurrency).toBe(14);
  });

  it("defaults RPC_MAX_BURST to 24 and RPC_BATCH_MAX_COUNT to 1 (current behavior)", () => {
    setEnv();
    const { config } = loadConfig();
    expect(config.indexer.rpcMaxBurst).toBe(24);
    expect(config.indexer.rpcBatchMaxCount).toBe(1);
  });

  it("plumbs RPC_MAX_BURST and RPC_BATCH_MAX_COUNT overrides through", () => {
    setEnv({ RPC_MAX_BURST: "200", RPC_BATCH_MAX_COUNT: "10" });
    const { config } = loadConfig();
    expect(config.indexer.rpcMaxBurst).toBe(200);
    expect(config.indexer.rpcBatchMaxCount).toBe(10);
  });
});

describe("RPC failover lag trip and hysteresis knobs (loadConfig)", () => {
  const PUBLIC_RPC = "https://rpc.example.test";
  const failoverWarnings = (warnings: string[]) => warnings.filter((w) => w.startsWith("RPC_FAILOVER"));

  it("defaults: trip beyond 1,000 blocks after 3 probes, recover within 100 for 3 probes, every 15s", () => {
    setEnv({ RPC_FALLBACK_URL: PUBLIC_RPC });
    const { config, warnings } = loadConfig();
    expect(config.rpcFallback).toMatchObject({
      url: PUBLIC_RPC,
      maxHeadLagBlocks: 1_000,
      lagTripProbes: 3,
      recoveryMaxHeadLagBlocks: 100,
      recoveryProbes: 3,
      probeIntervalMs: 15_000,
    });
    expect(config.chainId).toBe(4663); // the chain the fallback's eth_chainId must match
    expect(failoverWarnings(warnings)).toEqual([]);
  });

  it("is dormant without RPC_FALLBACK_URL", () => {
    setEnv();
    expect(loadConfig().config.rpcFallback.url).toBeUndefined();
  });

  it("plumbs explicit values through", () => {
    setEnv({
      RPC_FALLBACK_URL: PUBLIC_RPC,
      RPC_FAILOVER_MAX_HEAD_LAG: "600",
      RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG: "40",
      RPC_FAILOVER_LAG_TRIP_PROBES: "4",
      RPC_FAILOVER_RECOVERY_PROBES: "5",
    });
    expect(loadConfig().config.rpcFallback).toMatchObject({
      maxHeadLagBlocks: 600,
      recoveryMaxHeadLagBlocks: 40,
      lagTripProbes: 4,
      recoveryProbes: 5,
    });
  });

  it("clamps a recovery bound above the trip bound to it, naming both variables", () => {
    setEnv({ RPC_FALLBACK_URL: PUBLIC_RPC, RPC_FAILOVER_MAX_HEAD_LAG: "200", RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG: "500" });
    const { config, warnings } = loadConfig();
    expect(config.rpcFallback.recoveryMaxHeadLagBlocks).toBe(200);
    expect(failoverWarnings(warnings)).toEqual([
      "RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG (500) is above RPC_FAILOVER_MAX_HEAD_LAG (200); using 200, " +
        "which leaves no hysteresis between trip and recovery.",
    ]);
  });

  it("does not warn about the clamp with no fallback, or with the head comparison off", () => {
    setEnv({ RPC_FAILOVER_MAX_HEAD_LAG: "200", RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG: "500" });
    expect(failoverWarnings(loadConfig().warnings)).toEqual([]);
    setEnv({ RPC_FALLBACK_URL: PUBLIC_RPC, RPC_FAILOVER_MAX_HEAD_LAG: "0", RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG: "500" });
    const { config, warnings } = loadConfig();
    expect(config.rpcFallback).toMatchObject({ maxHeadLagBlocks: 0, recoveryMaxHeadLagBlocks: 0 });
    expect(failoverWarnings(warnings)).toEqual([]);
  });

  it("keeps at least one trip probe, and rejects a malformed bound at boot", () => {
    setEnv({ RPC_FALLBACK_URL: PUBLIC_RPC, RPC_FAILOVER_LAG_TRIP_PROBES: "0" });
    expect(loadConfig().config.rpcFallback.lagTripProbes).toBe(1);
    setEnv({ RPC_FALLBACK_URL: PUBLIC_RPC, RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG: "1e2" });
    expect(() => loadConfig()).toThrow(/RPC_FAILOVER_RECOVERY_MAX_HEAD_LAG must be an integer/);
  });

  it("slices the fallback budget by the role's share, like the primary's", () => {
    // The node VM's indexer with the totals the public RPC carried on 2026-10-01.
    setEnv({
      NEST_ROLE: "indexer",
      RPC_FALLBACK_URL: PUBLIC_RPC,
      RPC_FALLBACK_MAX_RPS: "28",
      RPC_FALLBACK_MAX_CONCURRENCY: "20",
    });
    expect(loadConfig().config.rpcFallback).toMatchObject({ maxRps: 6, maxConcurrency: 4 });
    setEnv({
      NEST_ROLE: "indexer",
      RPC_FALLBACK_URL: PUBLIC_RPC,
      RPC_FALLBACK_MAX_RPS: "28",
      RPC_FALLBACK_MAX_CONCURRENCY: "20",
      RPC_BUDGET_SHARE_INDEXER: "1",
    });
    expect(loadConfig().config.rpcFallback).toMatchObject({ maxRps: 28, maxConcurrency: 20 });
  });
});

describe("EXPLORER_LIVE_RECEIPTS (loadConfig)", () => {
  it("defaults to false — synthesized receipts remain the hosted-RPC mode", () => {
    setEnv();
    const { config } = loadConfig();
    expect(config.explorer.liveReceipts).toBe(false);
  });

  it("parses true", () => {
    setEnv({ EXPLORER_LIVE_RECEIPTS: "true" });
    const { config } = loadConfig();
    expect(config.explorer.liveReceipts).toBe(true);
  });
});

describe("TOKEN_METADATA_SWEEP (loadConfig)", () => {
  it("defaults to off: the whole-table re-read runs only when an operator asks", () => {
    setEnv();
    expect(loadConfig().config.tokenMetadataSweep).toBe(false);
  });

  it("parses 1", () => {
    setEnv({ TOKEN_METADATA_SWEEP: "1" });
    expect(loadConfig().config.tokenMetadataSweep).toBe(true);
  });
});

describe("API_RATE_LIMIT_AUTHED_RPM (loadConfig)", () => {
  it("defaults to a 6000/min ceiling, not to uncapped, whatever the per-IP cap is", () => {
    // Server-rendered pages reach the API with the token and no per-visitor
    // limit, so an unset knob must still leave token callers a ceiling.
    setEnv({ API_RATE_LIMIT_RPM: "120" });
    const { config } = loadConfig();
    expect(config.apiRateLimitRpm).toBe(120);
    expect(config.apiRateLimitAuthedRpm).toBe(6000);
    expect(API_RATE_LIMIT_AUTHED_RPM_DEFAULT).toBe(6000);
  });

  it("uncaps token callers only when an operator sets 0 explicitly", () => {
    setEnv({ API_RATE_LIMIT_AUTHED_RPM: "0" });
    expect(loadConfig().config.apiRateLimitAuthedRpm).toBe(0);
  });

  it("plumbs an explicit cap through and clamps a negative one to 0, like API_RATE_LIMIT_RPM", () => {
    setEnv({ API_RATE_LIMIT_AUTHED_RPM: "3000" });
    expect(loadConfig().config.apiRateLimitAuthedRpm).toBe(3000);
    setEnv({ API_RATE_LIMIT_AUTHED_RPM: "-5" });
    expect(loadConfig().config.apiRateLimitAuthedRpm).toBe(0);
  });

  it("rejects a value that is not an integer", () => {
    setEnv({ API_RATE_LIMIT_AUTHED_RPM: "6000/min" });
    expect(() => loadConfig()).toThrow(/API_RATE_LIMIT_AUTHED_RPM must be an integer/);
  });
});

describe("strict numeric env parsing (loadConfig)", () => {
  it("rejects an integer with trailing garbage instead of silently truncating", () => {
    // The real incident shape: a .env with a mangled line ending glues two
    // lines into one value. Number.parseInt would read this as 3000 AND
    // swallow the LOG_CHUNK_SIZE line entirely — half the config silently gone.
    setEnv({ LOG_CHUNK_SIZE: "3000LOG_CHUNK_SIZE=2000" });
    expect(() => loadConfig()).toThrow(/LOG_CHUNK_SIZE must be an integer/);
  });

  it("rejects a float with trailing garbage", () => {
    setEnv({ EXPLORER_TX_RETENTION_MULTIPLIER: "1.5x" });
    expect(() => loadConfig()).toThrow(/EXPLORER_TX_RETENTION_MULTIPLIER must be a number/);
  });

  it("still accepts plain integers, negatives, decimals and scientific notation", () => {
    // 1e15 is a documented example (.env.example MAX_MARKET_CAP_USD).
    setEnv({
      LOG_CHUNK_SIZE: "2000",
      EXPLORER_TX_RETENTION_MULTIPLIER: "1.5",
      MAX_MARKET_CAP_USD: "1e15",
    });
    const { config } = loadConfig();
    expect(config.indexer.logChunkSize).toBe(2000);
    expect(config.explorer.txRetentionMultiplier).toBe(1.5);
    expect(config.dex.maxMarketCapUsd).toBe(1e15);
  });
});

describe("RPC URL values never reach a boot warning or error (loadConfig)", () => {
  const KEY = "test-key-0000-not-real";

  it("names RPC_URL, not its value, when it is not an http(s)/ws(s) URL", () => {
    setEnv({ RPC_URL: `rpc.example.test/${KEY}` });
    const { warnings } = loadConfig();
    expect(warnings.some((w) => w.startsWith("RPC_URL is not an http(s) or ws(s) URL"))).toBe(true);
    expect(warnings.join("\n")).not.toContain(KEY);
    expect(warnings.join("\n")).not.toContain("rpc.example.test");
  });

  it("names RPC_FALLBACK_URL, not its value, when it is not an http(s)/ws(s) URL", () => {
    setEnv({ RPC_FALLBACK_URL: `ftp://rpc.example.test/${KEY}` });
    const { warnings } = loadConfig();
    expect(warnings.some((w) => w.startsWith("RPC_FALLBACK_URL is not an http(s) or ws(s) URL"))).toBe(true);
    expect(warnings.join("\n")).not.toContain(KEY);
  });

  it("does not echo a numeric value that a mangled .env glued a keyed URL onto", () => {
    setEnv({ LOG_CHUNK_SIZE: `3000RPC_URL=https://rpc.example.test/${KEY}` });
    expect(() => loadConfig()).toThrow(/LOG_CHUNK_SIZE must be an integer, got a \d+-character value/);
    let message = "";
    try {
      loadConfig();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain(KEY);
    expect(message).not.toContain("rpc.example.test");
  });

  it("still echoes a short rejected value that cannot hold a URL or another line", () => {
    setEnv({ LOG_CHUNK_SIZE: "20o0" });
    expect(() => loadConfig()).toThrow('LOG_CHUNK_SIZE must be an integer, got "20o0"');
  });
});

describe("explorer fast-forward tripwire (loadConfig)", () => {
  // 2026-08-12 incident: EXPLORER_MAX_LAG_BLOCKS=5000 with
  // EXPLORER_BACKFILL_BLOCKS=5000 parked the watermark exactly on its own jump
  // trigger — every poll re-jumped, zero rows landed for ~a day, and every
  // health surface stayed green. Boot must refuse the configuration outright.
  it("throws on the exact production-freeze combo (maxLag == backfill)", () => {
    setEnv({
      EXPLORER_CORE_INDEXER_ENABLED: "true",
      EXPLORER_MAX_LAG_BLOCKS: "5000",
      EXPLORER_BACKFILL_BLOCKS: "5000",
    });
    expect(() => loadConfig()).toThrow(/EXPLORER_MAX_LAG_BLOCKS/);
    expect(() => loadConfig()).toThrow(/re-jumps/);
  });

  it("throws when maxLag exceeds backfill but sits inside the 2000-block safety margin", () => {
    setEnv({
      EXPLORER_CORE_INDEXER_ENABLED: "true",
      EXPLORER_MAX_LAG_BLOCKS: "6500",
      EXPLORER_BACKFILL_BLOCKS: "5000",
    });
    expect(() => loadConfig()).toThrow(/safety margin/);
  });

  it("accepts maxLag with real headroom over backfill + margin", () => {
    setEnv({
      EXPLORER_CORE_INDEXER_ENABLED: "true",
      EXPLORER_MAX_LAG_BLOCKS: "12000",
      EXPLORER_BACKFILL_BLOCKS: "5000",
    });
    const { config } = loadConfig();
    expect(config.explorer.maxLagBlocks).toBe(12000);
    expect(config.explorer.backfillBlocks).toBe(5000);
  });

  it("accepts a disabled valve (maxLag = 0) with any backfill window", () => {
    setEnv({
      EXPLORER_CORE_INDEXER_ENABLED: "true",
      EXPLORER_MAX_LAG_BLOCKS: "0",
      EXPLORER_BACKFILL_BLOCKS: "5000",
    });
    const { config } = loadConfig();
    expect(config.explorer.maxLagBlocks).toBe(0);
  });

  it("stays quiet when the core indexer is disabled (the valve is inert)", () => {
    setEnv({
      EXPLORER_CORE_INDEXER_ENABLED: "false",
      EXPLORER_MAX_LAG_BLOCKS: "5000",
      EXPLORER_BACKFILL_BLOCKS: "5000",
    });
    expect(() => loadConfig()).not.toThrow();
  });
});

/**
 * Pool discovery treats the trusted factory set as a security boundary, so a
 * factory the code already knows must never drop out of it through a missing
 * .env line, and the provenance mode must never be guessed from a typo.
 */
describe("trusted DEX factories and DEX_POOL_PROVENANCE (loadConfig)", () => {
  const V2_A = "0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f";
  const V2_B = "0xfc2e4da3edb2e18100473339c763705d263d20a9";
  const V3 = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";
  const EXTRA = "0xe0c4ceb92d08ca985bb70fe0a22feb121a9854a8";
  const PAD_POOL_FACTORIES = LAUNCHPADS.flatMap((pad) => pad.poolFactories);

  it("unites both DEX lists, every launchpad pool factory and the extra list, lowercased and once each", () => {
    setEnv({
      DEX_FACTORY_ADDRESSES: `${V2_A.toUpperCase()},${V2_B}`,
      DEX_V3_FACTORY_ADDRESSES: V3,
      DEX_TRUSTED_FACTORY_ADDRESSES: `${EXTRA}, ${V2_A}`,
    });
    const { dex } = loadConfig().config;
    expect(dex.trustedFactories).toEqual([V2_A, V2_B, V3, ...PAD_POOL_FACTORIES, EXTRA]);
    // The source lists keep their own meaning (labels, metrics).
    expect(dex.factories).toEqual([V2_A, V2_B]);
    expect(dex.v3Factories).toEqual([V3]);
  });

  it("includes the V3 factory and the Pons, Party and Openfair pool factories", () => {
    setEnv({ DEX_FACTORY_ADDRESSES: V2_A, DEX_V3_FACTORY_ADDRESSES: V3 });
    const { trustedFactories } = loadConfig().config.dex;
    expect(trustedFactories).toContain(V3);
    expect(trustedFactories).toEqual(
      expect.arrayContaining([
        "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd",
        "0xe51960f1b45f1c9fb6d166e6a884f866fc70433b",
        "0x1ac9db4a2608ba45d6127b1737949b51bb54b7f3",
      ]),
    );
  });

  it("still trusts the launchpad pool factories with every list unset, so it does not warn", () => {
    setEnv();
    const { config, warnings } = loadConfig();
    expect(config.dex.trustedFactories).toEqual(PAD_POOL_FACTORIES);
    expect(warnings.some((w) => w.startsWith("No trusted DEX factory"))).toBe(false);
  });

  it("defaults DEX_POOL_PROVENANCE to observe and accepts either mode in any case", () => {
    setEnv();
    expect(loadConfig().config.dex.poolProvenance).toBe("observe");
    setEnv({ DEX_POOL_PROVENANCE: " Enforce " });
    expect(loadConfig().config.dex.poolProvenance).toBe("enforce");
    setEnv({ DEX_POOL_PROVENANCE: "observe" });
    expect(loadConfig().config.dex.poolProvenance).toBe("observe");
  });

  it("refuses an unknown DEX_POOL_PROVENANCE instead of guessing a mode", () => {
    setEnv({ DEX_POOL_PROVENANCE: "enforced" });
    expect(() => loadConfig()).toThrow(/DEX_POOL_PROVENANCE must be one of observe, enforce/);
  });

  it("warns with the mode's consequence when the trusted set is empty", async () => {
    vi.resetModules();
    vi.doMock("../launchpads/registry", () => ({ LAUNCHPADS: [] }));
    try {
      const { loadConfig: loadWithoutPads } = await import("./env");
      setEnv();
      expect(loadWithoutPads().warnings).toContainEqual(
        expect.stringContaining("every newly discovered V2/V3 pool will be counted as untrusted"),
      );
      setEnv({ DEX_POOL_PROVENANCE: "enforce" });
      expect(loadWithoutPads().warnings).toContainEqual(
        expect.stringContaining("no new V2/V3 pool will be discovered"),
      );
    } finally {
      vi.doUnmock("../launchpads/registry");
      vi.resetModules();
    }
  });
});

describe("V4_INIT_PREPASS_ENABLED (loadConfig)", () => {
  it("defaults to on", () => {
    setEnv();
    expect(loadConfig().config.dex.v4InitPrepassEnabled).toBe(true);
  });

  it("switches off on false or 0", () => {
    setEnv({ V4_INIT_PREPASS_ENABLED: "false" });
    expect(loadConfig().config.dex.v4InitPrepassEnabled).toBe(false);
    setEnv({ V4_INIT_PREPASS_ENABLED: "0" });
    expect(loadConfig().config.dex.v4InitPrepassEnabled).toBe(false);
  });
});

describe("CONFIRMATIONS (loadConfig)", () => {
  it("defaults to 40 — reorg protection on a ~10 blk/s chain, ~4s of latency", () => {
    setEnv();
    const { config } = loadConfig();
    expect(config.indexer.confirmations).toBe(40);
  });

  it("plumbs an explicit override through", () => {
    setEnv({ CONFIRMATIONS: "12" });
    const { config } = loadConfig();
    expect(config.indexer.confirmations).toBe(12);
  });
});

describe("V4_SWAP_RECONCILE_* (loadConfig)", () => {
  it("defaults ON with 2,000-block chunks, a 15-minute trailing cadence and no re-verify depth", () => {
    setEnv();
    const { config } = loadConfig();
    expect(config.dex.v4SwapReconcile).toEqual({
      enabled: true,
      chunkBlocks: 2_000,
      intervalMs: 900_000,
      trailingBlocks: 0,
    });
  });

  it("plumbs overrides through and the kill switch turns it off", () => {
    setEnv({
      V4_SWAP_RECONCILE_ENABLED: "0",
      V4_SWAP_RECONCILE_CHUNK_BLOCKS: "500",
      V4_SWAP_RECONCILE_INTERVAL_MS: "120000",
      V4_SWAP_RECONCILE_TRAILING_BLOCKS: "36000",
    });
    const { config } = loadConfig();
    expect(config.dex.v4SwapReconcile).toEqual({
      enabled: false,
      chunkBlocks: 500,
      intervalMs: 120_000,
      trailingBlocks: 36_000,
    });
  });

  it("floors chunk >= 100, interval >= 60s, trailing >= 0", () => {
    setEnv({
      V4_SWAP_RECONCILE_CHUNK_BLOCKS: "1",
      V4_SWAP_RECONCILE_INTERVAL_MS: "10",
      V4_SWAP_RECONCILE_TRAILING_BLOCKS: "-5",
    });
    const { config } = loadConfig();
    expect(config.dex.v4SwapReconcile?.chunkBlocks).toBe(100);
    expect(config.dex.v4SwapReconcile?.intervalMs).toBe(60_000);
    expect(config.dex.v4SwapReconcile?.trailingBlocks).toBe(0);
  });

  it("refuses a non-integer chunk size like every other integer knob", () => {
    setEnv({ V4_SWAP_RECONCILE_CHUNK_BLOCKS: "2000blocks" });
    expect(() => loadConfig()).toThrow(/V4_SWAP_RECONCILE_CHUNK_BLOCKS/);
  });
});

describe("OPS_NOTIFY_* (loadConfig)", () => {
  const opsWarnings = (warnings: string[]) => warnings.filter((w) => w.includes("OPS_NOTIFY"));

  it("defaults to disabled with a 24h reminder cadence and no warnings", () => {
    setEnv();
    const { config, warnings } = loadConfig();
    expect(config.opsNotify).toEqual({
      enabled: false,
      webhookUrl: undefined,
      format: undefined,
      telegramChatId: undefined,
      remindHours: 24,
      heartbeatUrl: undefined,
    });
    expect(opsWarnings(warnings)).toEqual([]);
  });

  it("stays silent about a half-set config while the switch is off", () => {
    setEnv({ OPS_NOTIFY_FORMAT: "bogus", OPS_NOTIFY_HEARTBEAT_URL: "nope" });
    const { config, warnings } = loadConfig();
    expect(config.opsNotify.enabled).toBe(false);
    expect(config.opsNotify.format).toBeUndefined();
    expect(opsWarnings(warnings)).toEqual([]);
  });

  it("plumbs a complete config through with no warnings", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_WEBHOOK_URL: "https://ntfy.sh/some-long-topic",
      OPS_NOTIFY_FORMAT: "NTFY",
      OPS_NOTIFY_REMIND_HOURS: "6",
      OPS_NOTIFY_HEARTBEAT_URL: "https://hc-ping.com/abc",
    });
    const { config, warnings } = loadConfig();
    expect(config.opsNotify).toEqual({
      enabled: true,
      webhookUrl: "https://ntfy.sh/some-long-topic",
      format: "ntfy",
      telegramChatId: undefined,
      remindHours: 6,
      heartbeatUrl: "https://hc-ping.com/abc",
    });
    expect(opsWarnings(warnings)).toEqual([]);
  });

  it("warns when enabled without a webhook URL", () => {
    setEnv({ OPS_NOTIFY_ENABLED: "true", OPS_NOTIFY_FORMAT: "discord" });
    const { warnings } = loadConfig();
    expect(opsWarnings(warnings)).toHaveLength(1);
    expect(opsWarnings(warnings)[0]).toMatch(/OPS_NOTIFY_WEBHOOK_URL is not/);
  });

  it("warns on an unknown format and leaves it undefined", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_WEBHOOK_URL: "https://hooks.example.test/x",
      OPS_NOTIFY_FORMAT: "pager",
    });
    const { config, warnings } = loadConfig();
    expect(config.opsNotify.format).toBeUndefined();
    expect(opsWarnings(warnings)).toHaveLength(1);
    expect(opsWarnings(warnings)[0]).toMatch(/discord\|slack\|telegram\|ntfy\|generic\|log/);
  });

  it("warns on telegram without a chat id", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_WEBHOOK_URL: "https://api.telegram.org/botTOKEN/sendMessage",
      OPS_NOTIFY_FORMAT: "telegram",
    });
    const { warnings } = loadConfig();
    expect(opsWarnings(warnings)).toHaveLength(1);
    expect(opsWarnings(warnings)[0]).toMatch(/OPS_NOTIFY_TELEGRAM_CHAT_ID/);
  });

  it("warns on non-http(s) webhook and heartbeat URLs", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_WEBHOOK_URL: "ftp://hooks.example.test/x",
      OPS_NOTIFY_FORMAT: "generic",
      OPS_NOTIFY_HEARTBEAT_URL: "hc-ping.com/abc",
    });
    const { warnings } = loadConfig();
    expect(opsWarnings(warnings)).toHaveLength(2);
    expect(opsWarnings(warnings)[0]).toMatch(/OPS_NOTIFY_WEBHOOK_URL is not an absolute http/);
    expect(opsWarnings(warnings)[1]).toMatch(/OPS_NOTIFY_HEARTBEAT_URL is not an absolute http/);
  });

  it("never echoes the webhook URL value into a warning", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_WEBHOOK_URL: "ftp://hooks.example.test/SECRET-VALUE",
      OPS_NOTIFY_FORMAT: "telegram",
    });
    const { warnings } = loadConfig();
    expect(warnings.join("\n")).not.toContain("SECRET-VALUE");
  });

  it("needs no URL for the dry-run log format", () => {
    setEnv({ OPS_NOTIFY_ENABLED: "true", OPS_NOTIFY_FORMAT: "log" });
    const { config, warnings } = loadConfig();
    expect(config.opsNotify.format).toBe("log");
    expect(opsWarnings(warnings)).toEqual([]);
  });

  it("clamps OPS_NOTIFY_REMIND_HOURS=0 to 1", () => {
    setEnv({ OPS_NOTIFY_REMIND_HOURS: "0" });
    expect(loadConfig().config.opsNotify.remindHours).toBe(1);
    setEnv({ OPS_NOTIFY_REMIND_HOURS: "-5" });
    expect(loadConfig().config.opsNotify.remindHours).toBe(1);
  });

  const DISCORD_URL = `https://discord.com/api/webhooks/112233445566778899/${"Zq7Kx2Lm9Pw4Rt6Yb1Nc8Vd3Hs5Jf0Ga".repeat(2)}`;
  const BOT_TOKEN = "7123456789:AAHq9Zr2Xw7Lm4Kp1Nv8Bt3Yc6Js5Df0Ge-Hu_Io";
  const CONFIG_KEY = Buffer.alloc(32, 7).toString("base64");

  it("plumbs the dedicated channels and the sealing keys through, with no webhook leg and no warnings", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_DISCORD_WEBHOOK_URL: DISCORD_URL,
      OPS_NOTIFY_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      OPS_NOTIFY_TELEGRAM_CHAT_ID: "-1001234567890",
      OPS_NOTIFY_CONFIG_KEY: CONFIG_KEY,
      OPS_NOTIFY_CONFIG_KEY_PREV: Buffer.alloc(32, 9).toString("base64"),
    });
    const { config, warnings } = loadConfig();
    expect(config.opsNotify).toMatchObject({
      enabled: true,
      webhookUrl: undefined,
      format: undefined,
      discordWebhookUrl: DISCORD_URL,
      telegramBotToken: BOT_TOKEN,
      telegramChatId: "-1001234567890",
      configKey: CONFIG_KEY,
    });
    expect(config.opsNotify.configKeyPrev).toBeDefined();
    expect(opsWarnings(warnings)).toEqual([]);
  });

  it("still warns about a half-set webhook leg beside a dedicated channel", () => {
    setEnv({ OPS_NOTIFY_ENABLED: "true", OPS_NOTIFY_DISCORD_WEBHOOK_URL: DISCORD_URL, OPS_NOTIFY_FORMAT: "slack" });
    const { warnings } = loadConfig();
    expect(opsWarnings(warnings)).toHaveLength(1);
    expect(opsWarnings(warnings)[0]).toMatch(/OPS_NOTIFY_WEBHOOK_URL is not/);
  });

  it("warns, by name only, about dedicated channels that cannot deliver", () => {
    setEnv({
      OPS_NOTIFY_ENABLED: "true",
      OPS_NOTIFY_DISCORD_WEBHOOK_URL: "https://evil.example.test/SECRET-DISCORD",
      OPS_NOTIFY_TELEGRAM_BOT_TOKEN: "SECRET-TELEGRAM",
    });
    const { warnings } = loadConfig();
    const ops = opsWarnings(warnings);
    expect(ops).toEqual([
      expect.stringMatching(/OPS_NOTIFY_DISCORD_WEBHOOK_URL is not a Discord webhook URL/),
      expect.stringMatching(/OPS_NOTIFY_TELEGRAM_BOT_TOKEN is not a BotFather token/),
      expect.stringMatching(/OPS_NOTIFY_TELEGRAM_CHAT_ID is not/),
    ]);
    expect(warnings.join("\n")).not.toMatch(/SECRET-(DISCORD|TELEGRAM)/);
    setEnv({ OPS_NOTIFY_ENABLED: "true", OPS_NOTIFY_TELEGRAM_BOT_TOKEN: BOT_TOKEN, OPS_NOTIFY_TELEGRAM_CHAT_ID: "@ops" });
    expect(opsWarnings(loadConfig().warnings)).toEqual([expect.stringMatching(/OPS_NOTIFY_TELEGRAM_CHAT_ID is not a numeric chat id/)]);
  });

  it("says the dedicated channels are ignored while the log dry run is selected", () => {
    setEnv({ OPS_NOTIFY_ENABLED: "true", OPS_NOTIFY_FORMAT: "log", OPS_NOTIFY_DISCORD_WEBHOOK_URL: DISCORD_URL });
    expect(opsWarnings(loadConfig().warnings)).toEqual([expect.stringMatching(/OPS_NOTIFY_FORMAT is log \(dry run\)/)]);
  });

  it("never lets OPS_NOTIFY_FORMAT select the runtime-only fan-out format", () => {
    setEnv({ OPS_NOTIFY_ENABLED: "true", OPS_NOTIFY_WEBHOOK_URL: "https://hooks.example.test/x", OPS_NOTIFY_FORMAT: "multi" });
    const { config, warnings } = loadConfig();
    expect(config.opsNotify.format).toBeUndefined();
    expect(opsWarnings(warnings)[0]).toMatch(/OPS_NOTIFY_FORMAT is missing or unrecognised/);
  });

  it("warns about a malformed sealing key even while paging is off, never echoing it", () => {
    setEnv({ OPS_NOTIFY_CONFIG_KEY: "SECRET-KEY-VALUE", OPS_NOTIFY_CONFIG_KEY_PREV: "SECRET-PREV-VALUE" });
    const { warnings } = loadConfig();
    expect(opsWarnings(warnings)).toEqual([
      expect.stringMatching(/OPS_NOTIFY_CONFIG_KEY is set but is not 32 bytes/),
      expect.stringMatching(/OPS_NOTIFY_CONFIG_KEY_PREV is set but is not 32 bytes/),
    ]);
    expect(warnings.join("\n")).not.toMatch(/SECRET-(KEY|PREV)-VALUE/);
    setEnv({ OPS_NOTIFY_CONFIG_KEY: CONFIG_KEY });
    expect(opsWarnings(loadConfig().warnings)).toEqual([]);
  });
});

describe("ALERTS_* external channels (loadConfig)", () => {
  // Fixture credentials in the right SHAPES, not real ones.
  const TOKEN = `123456789:${"A".repeat(35)}`;
  const KEY = Buffer.alloc(32, 7).toString("base64");
  const BASE = "https://nest.example.test";
  const channelWarnings = (warnings: string[]) =>
    warnings.filter((w) => /ALERTS_(TELEGRAM|DISCORD|CONTACT|PUBLIC)/.test(w));

  it("defaults to both channels OFF with the owner-ruling rails and no warnings", () => {
    setEnv();
    const { config, warnings } = loadConfig();
    expect(config.alerts).toMatchObject({
      telegramEnabled: false,
      telegramBotToken: undefined,
      telegramBotUsername: undefined,
      telegramLinkTtlSec: 600,
      discordEnabled: false,
      discordUsername: "Nest Alerts",
      discordAvatarUrl: undefined,
      discordGlobalPerMin: 300,
      contactKey: undefined,
      contactKeyPrev: undefined,
      externalMaxAgeSec: 600,
      externalPerOwnerPerHour: 60,
      externalSuspendAfterFails: 24,
      externalDryRun: false,
      publicBaseUrl: undefined,
    });
    expect(ALERTS_DISCORD_USERNAME_DEFAULT).toBe("Nest Alerts");
    expect(channelWarnings(warnings)).toEqual([]);
    const availability = resolveExternalChannels(config.alerts, config.role);
    expect(availability.TELEGRAM).toEqual({ enabled: false, available: false, missing: [] });
    expect(availability.DISCORD).toEqual({ enabled: false, available: false, missing: [] });
  });

  it("stays silent about half-set or malformed values while both flags are off", () => {
    setEnv({
      ALERTS_TELEGRAM_BOT_TOKEN: "nope",
      ALERTS_CONTACT_KEY: "short",
      ALERTS_CONTACT_KEY_PREV: "short",
      ALERTS_DISCORD_USERNAME: "Discord bot",
      ALERTS_DISCORD_AVATAR_URL: "http://x.test/a.png",
    });
    expect(channelWarnings(loadConfig().warnings)).toEqual([]);
  });

  it("Telegram on the explorer role needs the token — one warning, channel unavailable", () => {
    setEnv({ NEST_ROLE: "explorer", ALERTS_TELEGRAM_ENABLED: "true", ALERTS_PUBLIC_BASE_URL: BASE });
    const { config, warnings } = loadConfig();
    expect(channelWarnings(warnings)).toHaveLength(1);
    expect(channelWarnings(warnings)[0]).toMatch(
      /^ALERTS_TELEGRAM_ENABLED is set but ALERTS_TELEGRAM_BOT_TOKEN is missing or malformed on the explorer role/,
    );
    expect(channelWarnings(warnings)[0]).not.toMatch(/USERNAME/);
    expect(resolveExternalChannels(config.alerts, "explorer").TELEGRAM).toEqual({
      enabled: true,
      available: false,
      missing: ["ALERTS_TELEGRAM_BOT_TOKEN"],
    });
  });

  it("Telegram on the api role needs the username, never the token", () => {
    setEnv({ NEST_ROLE: "api", ALERTS_TELEGRAM_ENABLED: "true" });
    const { warnings } = loadConfig();
    expect(channelWarnings(warnings)).toHaveLength(1);
    expect(channelWarnings(warnings)[0]).toMatch(/ALERTS_TELEGRAM_BOT_USERNAME is missing or malformed on the api role/);
    expect(channelWarnings(warnings)[0]).not.toMatch(/BOT_TOKEN/);
  });

  it("names everything a single 'all' process lacks in ONE line per channel", () => {
    setEnv({
      NEST_ROLE: "all",
      ALERTS_TELEGRAM_ENABLED: "true",
      ALERTS_DISCORD_ENABLED: "true",
      ALERTS_PUBLIC_BASE_URL: BASE,
    });
    const lines = channelWarnings(loadConfig().warnings);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/ALERTS_TELEGRAM_BOT_TOKEN and ALERTS_TELEGRAM_BOT_USERNAME are missing/);
    expect(lines[1]).toMatch(/^ALERTS_DISCORD_ENABLED is set but ALERTS_CONTACT_KEY is missing or malformed/);
    expect(lines[1]).toMatch(/32 random bytes, base64-encoded/);
  });

  it("a malformed token or key counts as missing, and its value never reaches a warning", () => {
    const badToken = "123:SECRET-TOKEN-VALUE";
    const badKey = "SECRET-KEY-VALUE";
    setEnv({
      NEST_ROLE: "all",
      ALERTS_TELEGRAM_ENABLED: "true",
      ALERTS_TELEGRAM_BOT_TOKEN: badToken,
      ALERTS_TELEGRAM_BOT_USERNAME: "NestAlertsBot",
      ALERTS_DISCORD_ENABLED: "true",
      ALERTS_CONTACT_KEY: badKey,
      ALERTS_CONTACT_KEY_PREV: "SECRET-PREV-VALUE",
      ALERTS_PUBLIC_BASE_URL: BASE,
    });
    const { config, warnings } = loadConfig();
    const text = warnings.join("\n");
    expect(text).toContain("ALERTS_TELEGRAM_BOT_TOKEN is missing or malformed");
    expect(text).toContain("ALERTS_CONTACT_KEY is missing or malformed");
    expect(text).toContain("ALERTS_CONTACT_KEY_PREV is set but is not 32 bytes of base64");
    for (const secret of ["SECRET-TOKEN-VALUE", "SECRET-KEY-VALUE", "SECRET-PREV-VALUE"]) {
      expect(text).not.toContain(secret);
    }
    const availability = resolveExternalChannels(config.alerts, "all");
    expect(availability.TELEGRAM.available).toBe(false);
    expect(availability.DISCORD.available).toBe(false);
  });

  it("a complete configuration is available with no warnings, and the username loses its '@'", () => {
    setEnv({
      NEST_ROLE: "all",
      ALERTS_TELEGRAM_ENABLED: "true",
      ALERTS_TELEGRAM_BOT_TOKEN: TOKEN,
      ALERTS_TELEGRAM_BOT_USERNAME: "@NestAlertsBot",
      ALERTS_DISCORD_ENABLED: "yes",
      ALERTS_CONTACT_KEY: KEY,
      ALERTS_PUBLIC_BASE_URL: `${BASE}/`,
      ALERTS_EXTERNAL_DRY_RUN: "true",
    });
    const { config, warnings } = loadConfig();
    expect(channelWarnings(warnings)).toEqual([]);
    expect(config.alerts.telegramBotUsername).toBe("NestAlertsBot");
    expect(config.alerts.publicBaseUrl).toBe(BASE);
    expect(config.alerts.externalDryRun).toBe(true);
    const availability = resolveExternalChannels(config.alerts, "all");
    expect(availability.TELEGRAM).toEqual({ enabled: true, available: true, missing: [] });
    expect(availability.DISCORD).toEqual({ enabled: true, available: true, missing: [] });
  });

  it("the api role needs no token and the explorer role no username", () => {
    setEnv({
      NEST_ROLE: "api",
      ALERTS_TELEGRAM_ENABLED: "true",
      ALERTS_TELEGRAM_BOT_USERNAME: "NestAlertsBot",
    });
    expect(channelWarnings(loadConfig().warnings)).toEqual([]);
    setEnv({
      NEST_ROLE: "explorer",
      ALERTS_TELEGRAM_ENABLED: "true",
      ALERTS_TELEGRAM_BOT_TOKEN: TOKEN,
      ALERTS_PUBLIC_BASE_URL: BASE,
    });
    expect(channelWarnings(loadConfig().warnings)).toEqual([]);
  });

  it("the indexer role runs neither half: flags on, nothing set, nothing warned", () => {
    setEnv({ NEST_ROLE: "indexer", ALERTS_TELEGRAM_ENABLED: "true", ALERTS_DISCORD_ENABLED: "true" });
    const { config, warnings } = loadConfig();
    expect(channelWarnings(warnings)).toEqual([]);
    expect(resolveExternalChannels(config.alerts, "indexer").DISCORD).toEqual({
      enabled: true,
      available: false,
      missing: [],
    });
  });

  it("drops a Discord sender name or avatar Discord would refuse, with a warning", () => {
    setEnv({
      NEST_ROLE: "api",
      ALERTS_DISCORD_ENABLED: "true",
      ALERTS_CONTACT_KEY: KEY,
      ALERTS_DISCORD_USERNAME: "Discord Alerts",
      ALERTS_DISCORD_AVATAR_URL: "http://cdn.example.test/a.png",
    });
    const { config, warnings } = loadConfig();
    expect(config.alerts.discordUsername).toBe("Nest Alerts");
    expect(config.alerts.discordAvatarUrl).toBeUndefined();
    const lines = channelWarnings(warnings);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/ALERTS_DISCORD_USERNAME is not a name Discord accepts/);
    expect(lines[1]).toMatch(/ALERTS_DISCORD_AVATAR_URL is not an absolute https URL/);
  });

  it("keeps a valid sender name and avatar", () => {
    setEnv({
      ALERTS_DISCORD_USERNAME: "Nest Pings",
      ALERTS_DISCORD_AVATAR_URL: "https://cdn.example.test/a.png",
    });
    const { config } = loadConfig();
    expect(config.alerts.discordUsername).toBe("Nest Pings");
    expect(config.alerts.discordAvatarUrl).toBe("https://cdn.example.test/a.png");
  });

  it("warns on a missing or unusable public base URL only where messages are rendered", () => {
    setEnv({ NEST_ROLE: "explorer", ALERTS_DISCORD_ENABLED: "true", ALERTS_CONTACT_KEY: KEY });
    expect(channelWarnings(loadConfig().warnings)).toEqual([
      "ALERTS_PUBLIC_BASE_URL is not set — external alert messages will carry no link to Nest.",
    ]);
    setEnv({
      NEST_ROLE: "explorer",
      ALERTS_DISCORD_ENABLED: "true",
      ALERTS_CONTACT_KEY: KEY,
      ALERTS_PUBLIC_BASE_URL: `${BASE}/?ref=alert`,
    });
    const { config, warnings } = loadConfig();
    expect(config.alerts.publicBaseUrl).toBeUndefined();
    expect(channelWarnings(warnings)[0]).toMatch(/ALERTS_PUBLIC_BASE_URL is not an absolute http\(s\) URL/);
    // The api role renders nothing, so it has no use for the base URL.
    setEnv({ NEST_ROLE: "api", ALERTS_DISCORD_ENABLED: "true", ALERTS_CONTACT_KEY: KEY });
    expect(channelWarnings(loadConfig().warnings)).toEqual([]);
  });

  it("clamps the rails into their sane ranges", () => {
    setEnv({
      ALERTS_TELEGRAM_LINK_TTL_SEC: "5",
      ALERTS_DISCORD_GLOBAL_PER_MIN: "0",
      ALERTS_EXTERNAL_MAX_AGE_SEC: "-1",
      ALERTS_EXTERNAL_PER_OWNER_PER_HOUR: "0",
      ALERTS_EXTERNAL_SUSPEND_AFTER_FAILS: "0",
    });
    expect(loadConfig().config.alerts).toMatchObject({
      telegramLinkTtlSec: 60,
      discordGlobalPerMin: 1,
      externalMaxAgeSec: 1,
      externalPerOwnerPerHour: 1,
      externalSuspendAfterFails: 1,
    });
    setEnv({ ALERTS_TELEGRAM_LINK_TTL_SEC: "999999" });
    expect(loadConfig().config.alerts.telegramLinkTtlSec).toBe(3600);
  });

  it("refuses a non-integer rail like every other integer knob", () => {
    setEnv({ ALERTS_EXTERNAL_MAX_AGE_SEC: "600s" });
    expect(() => loadConfig()).toThrow(/ALERTS_EXTERNAL_MAX_AGE_SEC must be an integer/);
  });
});

describe("MONITOR_INGEST_TOKEN floor (loadConfig)", () => {
  it("refuses to start with a token shorter than 16 characters, like API_AUTH_TOKEN, without echoing it", () => {
    expect(MIN_SHARED_SECRET_LENGTH).toBe(16);
    setEnv({ MONITOR_INGEST_TOKEN: "SECRET-15-chars" });
    expect("SECRET-15-chars").toHaveLength(15);
    let message = "";
    try {
      loadConfig();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toBe("Environment variable MONITOR_INGEST_TOKEN must be at least 16 characters, got 15");
    expect(message).not.toContain("SECRET");
  });

  it("measures the trimmed value, and accepts 16 characters or an unset token", () => {
    // 18 characters raw, 12 once the padding is gone.
    setEnv({ MONITOR_INGEST_TOKEN: "   padded-short   " });
    expect(() => loadConfig()).toThrow("Environment variable MONITOR_INGEST_TOKEN must be at least 16 characters, got 12");
    setEnv({ MONITOR_INGEST_TOKEN: "0123456789abcdef" });
    expect(loadConfig().config.monitor.ingestToken).toBe("0123456789abcdef");
    setEnv({ MONITOR_INGEST_TOKEN: "  0123456789abcdef  " });
    expect(loadConfig().config.monitor.ingestToken).toBe("0123456789abcdef");
    setEnv({ MONITOR_INGEST_TOKEN: "" });
    expect(loadConfig().config.monitor.ingestToken).toBeUndefined();
  });
});

describe("SQL console monitor logins (MONITOR_DEX_PG_URL / MONITOR_EXPLORER_PG_URL)", () => {
  const DEX_URL = "postgres://nest_monitor_ro:monitor-secret-0123@db.internal:5432/nest";

  it("are optional: unset or blank leaves both undefined", () => {
    setEnv();
    const { config } = loadConfig();
    expect(config.monitor.dexPgUrl).toBeUndefined();
    expect(config.monitor.explorerPgUrl).toBeUndefined();
  });

  it("are read trimmed, each on its own, and never echoed in a boot warning", () => {
    setEnv({ MONITOR_DEX_PG_URL: `  ${DEX_URL}\r` });
    const { config, warnings } = loadConfig();
    expect(config.monitor.dexPgUrl).toBe(DEX_URL);
    expect(config.monitor.explorerPgUrl).toBeUndefined();
    expect(warnings.join("\n")).not.toContain("monitor-secret");
  });
});

describe("EXPLORER retention knobs (loadConfig)", () => {
  it("defaults to a DISABLED pruner with the documented knob values", () => {
    setEnv();
    const { config } = loadConfig();
    expect(config.explorer.retentionDays).toBe(0);
    expect(config.explorer.txRetentionMultiplier).toBe(2);
    expect(config.explorer.pruneBatchRows).toBe(50000);
    expect(config.explorer.pruneIntervalMs).toBe(30000);
  });

  it("floors each knob: multiplier >= 1, batch >= 1000, interval >= 5000", () => {
    setEnv({
      EXPLORER_RETENTION_DAYS: "-3",
      EXPLORER_TX_RETENTION_MULTIPLIER: "0.5",
      EXPLORER_PRUNE_BATCH_ROWS: "10",
      EXPLORER_PRUNE_INTERVAL_MS: "50",
    });
    const { config } = loadConfig();
    // Negative days clamp to 0 (disabled), never to a tiny live window.
    expect(config.explorer.retentionDays).toBe(0);
    // A sub-1 multiplier would make transactions OUTLIVED by their own logs.
    expect(config.explorer.txRetentionMultiplier).toBe(1);
    expect(config.explorer.pruneBatchRows).toBe(1000);
    expect(config.explorer.pruneIntervalMs).toBe(5000);
  });

  it("plumbs explicit values through", () => {
    setEnv({
      EXPLORER_RETENTION_DAYS: "7",
      EXPLORER_TX_RETENTION_MULTIPLIER: "3",
      EXPLORER_PRUNE_BATCH_ROWS: "20000",
      EXPLORER_PRUNE_INTERVAL_MS: "60000",
    });
    const { config } = loadConfig();
    expect(config.explorer.retentionDays).toBe(7);
    expect(config.explorer.txRetentionMultiplier).toBe(3);
    expect(config.explorer.pruneBatchRows).toBe(20000);
    expect(config.explorer.pruneIntervalMs).toBe(60000);
  });
});

describe("EXPLORER_HEAL_FALLBACK_RPC_URL (loadConfig)", () => {
  it("is unset by default — blocks the node cannot serve wait in explorer_blocked_blocks", () => {
    setEnv();
    expect(loadConfig().config.explorer.healFallbackRpcUrl).toBeUndefined();
  });

  it("parses the URL and warns when it is not an http(s)/ws(s) URL", () => {
    setEnv({ EXPLORER_HEAL_FALLBACK_RPC_URL: "https://rpc.mainnet.chain.robinhood.com" });
    expect(loadConfig().config.explorer.healFallbackRpcUrl).toBe("https://rpc.mainnet.chain.robinhood.com");

    setEnv({ EXPLORER_HEAL_FALLBACK_RPC_URL: "rpc.example.test" });
    const { config, warnings } = loadConfig();
    expect(config.explorer.healFallbackRpcUrl).toBe("rpc.example.test");
    expect(warnings.some((w) => w.startsWith("EXPLORER_HEAL_FALLBACK_RPC_URL is not an http(s) or ws(s) URL"))).toBe(true);
  });
});

describe("EXPLORER_PARTITION_* (loadConfig, Explorer Plan A PR-3)", () => {
  it("defaults: on, 3 ahead, 5-minute ticks, the 12-20 UTC band, a 72 h consumer hold, no test width", () => {
    setEnv({});
    expect(loadConfig().config.explorer.partitionManager).toEqual({
      enabled: true,
      ahead: 3,
      tickMs: 300_000,
      retireWindowUtc: { startHour: 12, endHour: 20 },
      consumerHoldHours: 72,
      testBlocks: undefined,
    });
  });

  it("takes valid values, clamps the rest, and warns (by name) on a malformed band, keeping 12-20", () => {
    setEnv({
      EXPLORER_PARTITION_MANAGER_ENABLED: "false",
      EXPLORER_PARTITION_AHEAD: "40",
      EXPLORER_PARTITION_TICK_MS: "1000",
      EXPLORER_PARTITION_RETIRE_WINDOW_UTC: "14-18",
      EXPLORER_PARTITION_CONSUMER_HOLD_HOURS: "0",
      EXPLORER_PARTITION_TEST_BLOCKS: "50000",
    });
    expect(loadConfig().config.explorer.partitionManager).toEqual({
      enabled: false,
      ahead: 12,
      tickMs: 30_000,
      retireWindowUtc: { startHour: 14, endHour: 18 },
      consumerHoldHours: 0,
      testBlocks: 50_000,
    });
    for (const bad of ["20-12", "12:00-20:00", "12-25", "noon"]) {
      setEnv({ EXPLORER_PARTITION_RETIRE_WINDOW_UTC: bad });
      const { config, warnings } = loadConfig();
      expect(config.explorer.partitionManager.retireWindowUtc).toEqual({ startHour: 12, endHour: 20 });
      expect(warnings.some((w) => w.startsWith("EXPLORER_PARTITION_RETIRE_WINDOW_UTC must be"))).toBe(true);
    }
  });
});
