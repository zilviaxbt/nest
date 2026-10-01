import { afterEach, describe, expect, it } from "vitest";

import { MIN_SHARED_SECRET_LENGTH, loadConfig } from "./env";

/**
 * Every env var these tests touch. Each is snapshotted on first write and
 * restored after each test, so this file leaves process.env exactly as found.
 */
const TOUCHED = [
  "RPC_URL",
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
  "EXPLORER_CORE_INDEXER_ENABLED",
  "EXPLORER_MAX_LAG_BLOCKS",
  "EXPLORER_BACKFILL_BLOCKS",
  "EXPLORER_RETENTION_DAYS",
  "EXPLORER_TX_RETENTION_MULTIPLIER",
  "EXPLORER_PRUNE_BATCH_ROWS",
  "EXPLORER_PRUNE_INTERVAL_MS",
  "LOG_CHUNK_SIZE",
  "CONFIRMATIONS",
  "MAX_MARKET_CAP_USD",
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
    EXPLORER_CORE_INDEXER_ENABLED: "",
    EXPLORER_MAX_LAG_BLOCKS: "",
    EXPLORER_BACKFILL_BLOCKS: "",
    EXPLORER_RETENTION_DAYS: "",
    EXPLORER_TX_RETENTION_MULTIPLIER: "",
    EXPLORER_PRUNE_BATCH_ROWS: "",
    EXPLORER_PRUNE_INTERVAL_MS: "",
    LOG_CHUNK_SIZE: "",
    CONFIRMATIONS: "",
    MAX_MARKET_CAP_USD: "",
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
