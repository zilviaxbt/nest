import { afterEach, describe, expect, it, vi } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILogger } from "../interfaces";
import { failoverRecord, makeHarness as makeMetricsHarness } from "../test/metricsHarness";
import type { OpsNotifyConfig, OpsNotifyFormat } from "../types";
import { INGEST_STALL_MS } from "./ingestOutcome";
import { FALLBACK_CRITICAL_AFTER_MS } from "./MetricsService";
import {
  META_OPS_NOTIFY_STATE,
  OPS_NOTIFY_BACKOFF_MAX_MS,
  OPS_NOTIFY_BACKOFF_MIN_MS,
  OPS_NOTIFY_CLEAR_PASSES,
  OPS_NOTIFY_CONFIRM_PASSES,
  OPS_NOTIFY_DELIVERY_RING,
  OPS_NOTIFY_HEARTBEAT_MIN_MS,
  OPS_NOTIFY_MAX_SENDS_PER_HOUR,
  OPS_NOTIFY_NO_SNAPSHOT_WARN_PASSES,
  OPS_NOTIFY_POLL_MS,
  OPS_NOTIFY_RESTORE_GRACE_MS,
  OPS_NOTIFY_STATE_VERSION,
  OpsNotifier,
  alertFingerprint,
  type OpsNotifierOptions,
} from "./OpsNotifier";
import { META_OPS_NOTIFY_CONFIG, applyOpsNotifyPatch, resolveOpsNotifyKeys } from "./opsNotifyConfig";
import { OpsNotifyConfigStore, bindOpsNotifyControl, type OpsNotifyProbes } from "./opsNotifyStore";
import {
  FanoutTransport,
  buildOpsNotifyTransport,
  type OpsNotifyChannelTransport,
  type OpsNotifyMessage,
  type OpsNotifyTransport,
  type OpsNotifyWireFormat,
  type OpsSendResult,
} from "./opsNotifyTransport";
import type { Alert, HealthSummary } from "./types";

// ---------------------------------------------------------------- fakes -----

interface LogCall {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  meta?: Record<string, unknown>;
}

function recordingLogger(): { logger: ILogger; calls: LogCall[] } {
  const calls: LogCall[] = [];
  const leaf = {
    debug: (message: string, meta?: Record<string, unknown>) => calls.push({ level: "debug", message, meta }),
    info: (message: string, meta?: Record<string, unknown>) => calls.push({ level: "info", message, meta }),
    warn: (message: string, meta?: Record<string, unknown>) => calls.push({ level: "warn", message, meta }),
    error: (message: string, meta?: Record<string, unknown>) => calls.push({ level: "error", message, meta }),
  };
  const logger = { ...leaf, child: () => logger, level: "debug" } as unknown as ILogger;
  return { logger, calls };
}

function memoryMeta(seed: Record<string, string> = {}): IExplorerMeta & { store: Map<string, string> } {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    store,
    get: async (key) => store.get(key),
    set: async (key, value) => {
      store.set(key, value);
    },
    getNumber: async (key) => {
      const raw = store.get(key);
      return raw === undefined ? undefined : Number(raw);
    },
    setNumber: async (key, value) => {
      store.set(key, String(value));
    },
  };
}

class RecordingTransport implements OpsNotifyTransport {
  public readonly sent: OpsNotifyMessage[] = [];
  /** Results consumed in order; the last one repeats once exhausted. */
  public results: OpsSendResult[] = [{ ok: true }];
  /** When set, every send waits for it — a pass held open mid-delivery. */
  public gate: Promise<void> | undefined;

  constructor(
    public readonly targetHost: string = "hooks.example.test",
    public readonly format: OpsNotifyFormat = "generic",
  ) {}

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    if (this.gate) await this.gate;
    const result = this.results.length > 1 ? this.results.shift()! : this.results[0];
    if (result.ok) this.sent.push(message);
    return result;
  }
}

/**
 * Runtime transport factory for applyConfig tests: one RecordingTransport per
 * webhook host, so "the same destination" and "a different destination" are
 * just two URLs, and every transport built is kept for inspection.
 */
function transportFactory(): {
  build: (config: OpsNotifyConfig) => RecordingTransport | null;
  built: RecordingTransport[];
  latest: (host: string) => RecordingTransport | undefined;
} {
  const built: RecordingTransport[] = [];
  return {
    built,
    build: (config) => {
      if (!config.enabled || !config.webhookUrl) return null;
      const t = new RecordingTransport(new URL(config.webhookUrl).host);
      built.push(t);
      return t;
    },
    latest: (host) => [...built].reverse().find((t) => t.targetHost === host),
  };
}

const CONFIG_A: OpsNotifyConfig = {
  enabled: true,
  webhookUrl: "https://hooks.example.test/secret-token",
  format: "generic",
  telegramChatId: undefined,
  remindHours: 24,
  heartbeatUrl: undefined,
};
const CONFIG_B: OpsNotifyConfig = { ...CONFIG_A, webhookUrl: "https://hooks.other.test/another-secret" };

const T0 = 1_760_000_000_000;
const STEP = OPS_NOTIFY_POLL_MS;
const HOUR = 3_600_000;
/** Passes from the first snapshot until a restored entry's absence starts to count. */
const GRACE_PASSES = Math.ceil(OPS_NOTIFY_RESTORE_GRACE_MS / STEP);

const STALE_HEAD: Alert = {
  level: "critical",
  component: "rpc",
  message:
    "CHAIN HEAD IS STALE — the node's newest block is 5d 19h old. The node has stopped following the chain (check the parent-chain RPC balance/key and the sequencer feed) or the chain halted. Lag figures are meaningless until this clears.",
};
const EXPLORER_STOPPED: Alert = {
  level: "critical",
  component: "explorer",
  message:
    "Explorer ingestion stopped — no blocks committed in 4m while 5,000 blocks behind head (watermark motion is not ingestion)",
};
const DEX_STOPPED: Alert = {
  level: "critical",
  component: "indexer",
  message: "DEX ingestion stopped — 0 blocks/min for 3m while 2,000 blocks behind head",
};
const LOOP_P99: Alert = {
  level: "critical",
  component: "process",
  message: "Event-loop p99 delay is 612ms — ingestion may stall",
};
const FALLBACK_WARN: Alert = {
  level: "warn",
  component: "rpc",
  message: "RPC FALLBACK MODE — indexer serving from the secondary endpoint (primary unhealthy)",
};
const BACKFILL_INFO: Alert = {
  level: "info",
  component: "backfill",
  message: "Historical on-chain ingestion still in progress",
};

function health(alerts: Alert[]): HealthSummary {
  const critical = alerts.some((a) => a.level === "critical");
  return { status: critical ? "unhealthy" : "healthy", score: critical ? 60 : 100, alerts };
}

interface Harness {
  notifier: OpsNotifier;
  transport: RecordingTransport;
  meta: ReturnType<typeof memoryMeta>;
  logs: LogCall[];
  /** Alerts the next cachedSnapshot() returns; mutate between passes. */
  alerts: Alert[];
  snapshotCalls: number;
  heartbeatCalls: number[];
  /** Run one pass at `now`, then return it. */
  pass(now: number): Promise<number>;
  /** Run `n` consecutive passes STEP apart starting at `from`; returns the last `now`. */
  passes(from: number, n: number): Promise<number>;
}

function makeHarness(
  overrides: Partial<{
    config: Partial<OpsNotifyConfig>;
    transport: RecordingTransport | null;
    meta: ReturnType<typeof memoryMeta>;
    alerts: Alert[];
    stale: boolean;
    /** cachedSnapshot() throws (a broken reader). */
    snapshotThrows: boolean;
    /** cachedSnapshot() returns null (nothing has built a snapshot). */
    noSnapshot: boolean;
    heartbeatRejects: boolean;
    /** Extra notifier options (buildTransport, refreshConfig, timers). */
    options: OpsNotifierOptions;
  }> = {},
): Harness {
  const config: OpsNotifyConfig = {
    enabled: true,
    webhookUrl: "https://hooks.example.test/secret-token",
    format: "generic",
    telegramChatId: undefined,
    remindHours: 24,
    heartbeatUrl: undefined,
    ...overrides.config,
  };
  const transport = overrides.transport === undefined ? new RecordingTransport() : overrides.transport;
  const meta = overrides.meta ?? memoryMeta();
  const { logger, calls } = recordingLogger();
  const h: Harness = {
    notifier: undefined as unknown as OpsNotifier,
    transport: transport ?? new RecordingTransport(),
    meta,
    logs: calls,
    alerts: overrides.alerts ?? [],
    snapshotCalls: 0,
    heartbeatCalls: [],
    pass: async (now) => {
      await h.notifier.runOnce(now);
      return now;
    },
    passes: async (from, n) => {
      let now = from;
      for (let i = 0; i < n; i++) {
        now = from + i * STEP;
        await h.notifier.runOnce(now);
      }
      return now;
    },
  };
  let clockNow = T0;
  const source = {
    cachedSnapshot: () => {
      h.snapshotCalls += 1;
      if (overrides.snapshotThrows) throw new Error("snapshot reader broken");
      if (overrides.noSnapshot) return null;
      return { timestamp: clockNow, stale: overrides.stale ?? false, health: health(h.alerts) };
    },
  };
  h.notifier = new OpsNotifier(config, source, transport, meta, { role: "indexer", box: "node VM" }, logger, {
    clock: () => clockNow,
    heartbeat: async (url) => {
      h.heartbeatCalls.push(clockNow);
      if (overrides.heartbeatRejects) throw new Error(`unreachable ${url}`);
    },
    ...overrides.options,
  });
  // Keep the fake clock in step with the `now` each pass is driven with, so
  // sendTest()/status() see the same time the state machine does.
  const origRunOnce = h.notifier.runOnce.bind(h.notifier);
  h.notifier.runOnce = async (now: number = clockNow) => {
    clockNow = now;
    await origRunOnce(now);
  };
  return h;
}

/** A persisted record as THIS harness's transport would have written it. */
function persistedFor(
  entries: Array<{ alert: Alert; firstSeenAt: number; notifiedAt: number; lastNotifiedAt?: number }>,
  identity: Partial<{ v: number; format: string; targetHost: string }> = {},
): string {
  return JSON.stringify({
    v: OPS_NOTIFY_STATE_VERSION,
    box: "node VM",
    role: "indexer",
    format: "generic",
    targetHost: "hooks.example.test",
    updatedAt: T0 - HOUR,
    ...identity,
    active: entries.map((e) => ({
      fingerprint: alertFingerprint(e.alert),
      component: e.alert.component,
      message: e.alert.message,
      firstSeenAt: e.firstSeenAt,
      notifiedAt: e.notifiedAt,
      lastNotifiedAt: e.lastNotifiedAt ?? e.notifiedAt,
    })),
  });
}

// ---------------------------------------------------------------- tests -----

describe("OpsNotifier onset / persistence / reminder / clear", () => {
  it("needs CONFIRM_PASSES consecutive sightings before the onset page", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    await h.pass(T0);
    expect(h.transport.sent).toHaveLength(0);
    await h.pass(T0 + STEP);
    expect(h.transport.sent).toHaveLength(1);
    const msg = h.transport.sent[0];
    expect(msg.kind).toBe("critical");
    expect(msg.title).toBe("[NEST OPS] CRITICAL on node VM (indexer)");
    expect(msg.body).toContain("NEW:");
    expect(msg.body).toContain(" - rpc: CHAIN HEAD IS STALE");
    expect(msg.body).toContain("Health: unhealthy (score 60)");
    expect(msg.body).not.toContain("suppressed");
    expect(OPS_NOTIFY_CONFIRM_PASSES).toBe(2);
  });

  it("requires the sightings to be CONSECUTIVE — two isolated blips never add up to a page", async () => {
    // The 'process' critical is the p99 of a 2s probe window: one GC pause
    // caught at snapshot time. Present/absent/present must not confirm.
    const h = makeHarness({ alerts: [LOOP_P99] });
    let now = T0;
    for (let i = 0; i < 12; i++) {
      h.alerts = i % 2 === 0 ? [LOOP_P99] : [];
      await h.pass(now);
      now += STEP;
    }
    expect(h.transport.sent).toHaveLength(0);
    expect(h.notifier.status().active).toHaveLength(0);

    // present, absent, present, present: the count restarts at the absence, so
    // the onset lands on the fourth pass and dates from the third.
    const h2 = makeHarness({ alerts: [LOOP_P99] });
    await h2.pass(T0);
    h2.alerts = [];
    await h2.pass(T0 + STEP);
    h2.alerts = [LOOP_P99];
    await h2.pass(T0 + 2 * STEP);
    expect(h2.transport.sent).toHaveLength(0);
    await h2.pass(T0 + 3 * STEP);
    expect(h2.transport.sent).toHaveLength(1);
    expect(h2.notifier.status().active[0]).toMatchObject({ component: "process", since: T0 + 2 * STEP });
  });

  it("pages a persisting condition once, however its detail text changes", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    let now = await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);
    for (let i = 0; i < 200; i++) {
      now += STEP;
      const age = i % 3 === 0 ? "5d 19h" : i % 3 === 1 ? "5d 20h" : "6d 0h";
      h.alerts = [{ ...STALE_HEAD, message: STALE_HEAD.message.replace("5d 19h", age) }];
      await h.pass(now);
    }
    expect(h.transport.sent).toHaveLength(1);
    // Status carries the latest wording's headline and the original onset time.
    const status = h.notifier.status();
    expect(status.active).toHaveLength(1);
    expect(status.active[0]).toMatchObject({ component: "rpc", headline: "CHAIN HEAD IS STALE", since: T0 });
    // Nothing was written to meta since the single transition.
    expect(h.meta.store.size).toBe(1);
  });

  it("sends a STILL CRITICAL reminder once per remindHours with a since-duration", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD], config: { remindHours: 2 } });
    await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);
    // Just under the interval: nothing.
    await h.pass(T0 + STEP + 2 * HOUR - 1);
    expect(h.transport.sent).toHaveLength(1);
    // At the interval: one reminder.
    await h.pass(T0 + STEP + 2 * HOUR);
    expect(h.transport.sent).toHaveLength(2);
    const reminder = h.transport.sent[1];
    expect(reminder.kind).toBe("reminder");
    expect(reminder.title).toBe("[NEST OPS] STILL CRITICAL on node VM (indexer)");
    expect(reminder.body).toMatch(/STILL CRITICAL \(since 2h 0m\):/);
    expect(reminder.body).toContain(" - rpc: CHAIN HEAD IS STALE");
    // A second reminder only after another full interval.
    await h.pass(T0 + STEP + 3 * HOUR);
    expect(h.transport.sent).toHaveLength(2);
    await h.pass(T0 + STEP + 4 * HOUR);
    expect(h.transport.sent).toHaveLength(3);
  });

  it("announces CLEARED only after CLEAR_PASSES consecutive absences, then forgets the entry", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    let now = await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);
    // Condition persists ~2h then vanishes.
    now += 2 * HOUR;
    await h.pass(now);
    h.alerts = [];
    for (let i = 0; i < OPS_NOTIFY_CLEAR_PASSES - 1; i++) {
      now += STEP;
      await h.pass(now);
    }
    expect(h.transport.sent).toHaveLength(1);
    now += STEP;
    await h.pass(now);
    expect(h.transport.sent).toHaveLength(2);
    const cleared = h.transport.sent[1];
    expect(cleared.kind).toBe("cleared");
    expect(cleared.title).toBe("[NEST OPS] CLEARED on node VM (indexer)");
    expect(cleared.body).toMatch(/CLEARED \(after 2h \d+m\):/);
    expect(cleared.body).toContain(" - rpc: CHAIN HEAD IS STALE");
    expect(cleared.body).toContain("Health: healthy (score 100)");
    expect(h.notifier.status().active).toHaveLength(0);
    // The persisted announced set is now empty and tagged with the destination.
    const persisted = JSON.parse(h.meta.store.get(META_OPS_NOTIFY_STATE)!) as Record<string, unknown>;
    expect(persisted).toMatchObject({
      v: OPS_NOTIFY_STATE_VERSION,
      format: "generic",
      targetHost: "hooks.example.test",
      active: [],
    });
  });

  it("absorbs a short flap (absent < CLEAR_PASSES) with no page and a reset miss counter", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    let now = await h.passes(T0, 2);
    h.alerts = [];
    now = await h.passes(now + STEP, 2);
    h.alerts = [STALE_HEAD];
    now = await h.passes(now + STEP, 3);
    expect(h.transport.sent).toHaveLength(1);
    // Still tracked as the same incident (since T0).
    expect(h.notifier.status().active[0]).toMatchObject({ since: T0 });
    // And a fresh absence needs the full CLEAR_PASSES again.
    h.alerts = [];
    now = await h.passes(now + STEP, OPS_NOTIFY_CLEAR_PASSES - 1);
    expect(h.transport.sent).toHaveLength(1);
    await h.pass(now + STEP);
    expect(h.transport.sent).toHaveLength(2);
  });

  it("drops an unconfirmed blip silently", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    await h.pass(T0);
    h.alerts = [];
    await h.passes(T0 + STEP, OPS_NOTIFY_CLEAR_PASSES + 1);
    expect(h.transport.sent).toHaveLength(0);
    // Reappearing afterwards starts a fresh confirmation window.
    h.alerts = [STALE_HEAD];
    await h.pass(T0 + 10 * STEP);
    expect(h.transport.sent).toHaveLength(0);
    await h.pass(T0 + 11 * STEP);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.notifier.status().active[0]).toMatchObject({ since: T0 + 10 * STEP });
  });
});

describe("OpsNotifier batching and filtering", () => {
  it("batches two criticals confirming in the same pass into one page", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD, EXPLORER_STOPPED] });
    await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);
    const body = h.transport.sent[0].body;
    expect(body).toContain(" - rpc: CHAIN HEAD IS STALE");
    expect(body).toContain(" - explorer: Explorer ingestion stopped");
  });

  it("puts a clear and an onset landing on the same pass into one page with both sections", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    let now = await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);
    // Stale head vanishes; explorer stall appears two passes later so its
    // confirmation (pass 2 of presence) coincides with the 4th absence.
    h.alerts = [];
    now = await h.passes(now + STEP, 2);
    h.alerts = [EXPLORER_STOPPED];
    await h.passes(now + STEP, 2);
    expect(h.transport.sent).toHaveLength(2);
    const msg = h.transport.sent[1];
    expect(msg.kind).toBe("critical"); // onset outranks clear for the title
    expect(msg.title).toContain("CRITICAL on");
    expect(msg.body).toMatch(/NEW:\n - explorer: Explorer ingestion stopped/);
    expect(msg.body).toMatch(/CLEARED \(after [^)]+\):\n - rpc: CHAIN HEAD IS STALE/);
  });

  it("pages only on criticals — warn and info alerts never send", async () => {
    const h = makeHarness({ alerts: [FALLBACK_WARN, BACKFILL_INFO] });
    await h.passes(T0, 10);
    expect(h.transport.sent).toHaveLength(0);
    expect(h.notifier.status().active).toHaveLength(0);
  });

  it("pages an RPC failover persisting past 15 minutes and an erroring fallback (owner ruling O6)", async () => {
    // The alerts are the real healthSummary's, built through the shared snapshot
    // harness, so this test follows the rule's wording instead of restating it.
    const failoverAlerts = async (tripAgoMs: number | null, fallbackFailures: number): Promise<Alert[]> => {
      const m = makeMetricsHarness();
      if (tripAgoMs !== null) {
        m.exMeta.set("rpc:failover:indexer", failoverRecord("fallback", Date.now() - tripAgoMs));
      }
      for (let i = 0; i < fallbackFailures; i++) m.metrics.recordRpc("fallback:getLogs", false, 20);
      const s = await m.seam.buildSnapshot();
      return s.health.alerts.filter(
        (a) => a.component === "rpc" && /^(RPC FALLBACK MODE|FALLBACK RPC FAILING)/.test(a.message),
      );
    };

    const h = makeHarness({ alerts: await failoverAlerts(60_000, 0) });
    expect(h.alerts.map((a) => a.level)).toEqual(["warn"]);
    await h.passes(T0, 4);
    expect(h.transport.sent).toHaveLength(0); // the fresh trip is a warn
    h.alerts = await failoverAlerts(FALLBACK_CRITICAL_AFTER_MS + 60_000, 0);
    expect(h.alerts.map((a) => a.level)).toEqual(["critical"]);
    await h.passes(T0 + 4 * STEP, OPS_NOTIFY_CONFIRM_PASSES);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].body).toContain(" - rpc: RPC FALLBACK MODE");

    const h2 = makeHarness({ alerts: await failoverAlerts(null, 6) });
    expect(h2.alerts.map((a) => a.level)).toEqual(["critical"]);
    await h2.passes(T0, OPS_NOTIFY_CONFIRM_PASSES);
    expect(h2.transport.sent).toHaveLength(1);
    expect(h2.transport.sent[0].body).toContain(" - rpc: FALLBACK RPC FAILING");
  });

  it("treats the serve-time injected stale-snapshot critical like any other", async () => {
    const stale: Alert = {
      level: "critical",
      component: "monitor",
      message: "Metrics snapshot is STALE — dashboards are showing data from 17m ago (snapshot builder dead or wedged)",
    };
    const h = makeHarness({ alerts: [stale], stale: true });
    await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].body).toContain(" - monitor: Metrics snapshot is STALE");
  });
});

describe("OpsNotifier delivery failure, rail and backoff", () => {
  it("keeps the onset pending across failures, backs off exponentially to the cap, warns once, then sends once", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    h.transport.results = [{ ok: false, status: 500, detail: "http 500" }];
    let now = await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(0);
    expect(h.notifier.status().active).toHaveLength(0); // not announced → not in status
    expect(h.notifier.status().lastSendError).toBe("http 500");

    // Backoff MIN honored: a pass inside the window does not even attempt.
    let attempts = 0;
    const origSend = h.transport.send.bind(h.transport);
    h.transport.send = async (m) => {
      attempts += 1;
      return origSend(m);
    };
    await h.pass(now + STEP); // 30s later — exactly at BACKOFF_MIN, attempt allowed
    expect(attempts).toBe(1);
    now += STEP;
    // Next window doubles to 60s: a pass at +30s is skipped, +60s attempts.
    await h.pass(now + STEP);
    expect(attempts).toBe(1);
    await h.pass(now + 2 * STEP);
    expect(attempts).toBe(2);
    now += 2 * STEP;
    // Keep failing until the cap; every attempt doubles: 120s, 240s, 480s, 600s(cap), 600s...
    const expectedWaits = [120_000, 240_000, 480_000, OPS_NOTIFY_BACKOFF_MAX_MS, OPS_NOTIFY_BACKOFF_MAX_MS];
    for (const wait of expectedWaits) {
      const before = attempts;
      await h.pass(now + wait - STEP); // one poll early: no attempt
      expect(attempts).toBe(before);
      await h.pass(now + wait);
      expect(attempts).toBe(before + 1);
      now += wait;
    }
    expect(OPS_NOTIFY_BACKOFF_MIN_MS).toBe(30_000);

    // Only ONE warn line for the whole streak.
    expect(h.logs.filter((l) => l.level === "warn")).toHaveLength(1);
    // The destination recovers: the same onset goes out exactly once, and the
    // warn-once streak logs a recovery line.
    h.transport.results = [{ ok: true }];
    await h.pass(now + OPS_NOTIFY_BACKOFF_MAX_MS);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].body).toContain("NEW:");
    expect(h.notifier.status().lastSendError).toBeNull();
    expect(h.logs.some((l) => l.level === "info" && /recovered/.test(l.message))).toBe(true);
    await h.passes(now + OPS_NOTIFY_BACKOFF_MAX_MS + STEP, 5);
    expect(h.transport.sent).toHaveLength(1);
  });

  it("swallows a throwing cachedSnapshot(): no send, state untouched, next pass proceeds", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD], snapshotThrows: true });
    await h.passes(T0, 3);
    expect(h.transport.sent).toHaveLength(0);
    expect(h.snapshotCalls).toBe(3);
    expect(h.logs.filter((l) => l.level === "warn" || l.level === "error")).toHaveLength(0);
    // Same notifier, reader recovers: the confirmation window starts fresh.
    const h2 = makeHarness({ alerts: [STALE_HEAD] });
    await h2.passes(T0, 2);
    expect(h2.transport.sent).toHaveLength(1);
  });

  it("rails flaps at MAX_SENDS_PER_HOUR but lets a rule's FIRST onset through, confessing the count", async () => {
    // One rule flapping: onset / clear / onset / clear ... burns the hourly rail
    // in nine minutes (each cycle is CONFIRM + CLEAR passes).
    const h = makeHarness({ alerts: [STALE_HEAD] });
    let now = T0;
    for (let cycle = 0; cycle < OPS_NOTIFY_MAX_SENDS_PER_HOUR / 2; cycle++) {
      h.alerts = [STALE_HEAD];
      now = await h.passes(now, OPS_NOTIFY_CONFIRM_PASSES) + STEP;
      h.alerts = [];
      now = await h.passes(now, OPS_NOTIFY_CLEAR_PASSES) + STEP;
    }
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR);
    expect(h.transport.sent.map((m) => m.kind)).toEqual(
      Array.from({ length: OPS_NOTIFY_MAX_SENDS_PER_HOUR }, (_, i) => (i % 2 === 0 ? "critical" : "cleared")),
    );

    // The flapper comes back: its re-onset (it cleared within the hour) is
    // held by the rail.
    h.alerts = [STALE_HEAD];
    now = await h.passes(now, OPS_NOTIFY_CONFIRM_PASSES + 1) + STEP;
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR);
    expect(h.notifier.status().suppressedThisHour).toBeGreaterThan(0);

    // A NEVER-announced rule confirms while the rail is full: the page the
    // notifier exists for goes out anyway, carrying only that onset plus the
    // confession — the flapper's re-onset stays deferred.
    h.alerts = [STALE_HEAD, EXPLORER_STOPPED];
    now = await h.passes(now, OPS_NOTIFY_CONFIRM_PASSES) + STEP;
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR + 1);
    const firstOnset = h.transport.sent.at(-1)!;
    expect(firstOnset.kind).toBe("critical");
    expect(firstOnset.body).toContain(" - explorer: Explorer ingestion stopped");
    expect(firstOnset.body).not.toContain("CHAIN HEAD IS STALE");
    expect(firstOnset.body).toMatch(/\d+ pages? suppressed by the hourly rail\./);
    expect(h.notifier.status().suppressedThisHour).toBe(0);
    expect(h.notifier.status().active.map((a) => a.component)).toEqual(["explorer"]);

    // The explorer stall then clears: a clear is railed too (state kept, misses
    // still counting), so nothing more goes out inside the hour...
    h.alerts = [STALE_HEAD];
    const lastInHour = await h.passes(now, OPS_NOTIFY_CLEAR_PASSES + 2);
    expect(lastInHour).toBeLessThan(T0 + HOUR);
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR + 1);
    expect(h.notifier.status().suppressedThisHour).toBeGreaterThan(0);

    // ...and the exempt send counted against the hour too: one send ageing out
    // still leaves the rail full...
    await h.pass(T0 + HOUR + STEP);
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR + 1);
    // ...until enough of the flap's sends age out of the trailing hour; then the
    // deferred re-onset and the deferred clear go out together, still confessing.
    await h.pass(T0 + HOUR + 6 * STEP);
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR + 2);
    const released = h.transport.sent.at(-1)!;
    expect(released.kind).toBe("critical");
    expect(released.body).toMatch(/NEW:\n - rpc: CHAIN HEAD IS STALE/);
    expect(released.body).toMatch(/CLEARED \(after [^)]+\):\n - explorer: Explorer ingestion stopped/);
    expect(released.body).toMatch(/\d+ pages? suppressed by the hourly rail\./);
    expect(h.notifier.status().suppressedThisHour).toBe(0);
  });

  it("bypasses rail and backoff for an operator test page and touches no state", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD] });
    h.transport.results = [{ ok: false, status: 500, detail: "http 500" }];
    await h.passes(T0, 2);
    h.transport.results = [{ ok: true }];
    const result = await h.notifier.sendTest();
    expect(result.ok).toBe(true);
    const test = h.transport.sent.at(-1)!;
    expect(test.kind).toBe("test");
    expect(test.title).toBe("[NEST OPS] TEST from node VM (indexer)");
    expect(test.body).toMatch(/^Test page requested from the ops dashboard at \d{4}-\d{2}-\d{2}T/);
    // The pending onset is still pending (no announced entries).
    expect(h.notifier.status().active).toHaveLength(0);
    expect(h.notifier.status().lastSentAt).toBeNull();
  });
});

describe("OpsNotifier restart persistence", () => {
  const persisted = persistedFor([
    { alert: STALE_HEAD, firstSeenAt: T0 - 5 * HOUR, notifiedAt: T0 - 5 * HOUR },
  ]);

  it("restores an announced critical and does not re-page it when still present", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: persisted }) });
    await h.notifier.start();
    await h.notifier.stop(); // clears the timers; we drive passes by hand
    expect(h.notifier.status().active).toEqual([
      { component: "rpc", headline: "CHAIN HEAD IS STALE", since: T0 - 5 * HOUR, lastNotifiedAt: T0 - 5 * HOUR },
    ]);
    await h.passes(T0, 10);
    expect(h.transport.sent).toHaveLength(0);
  });

  it("announces CLEARED after the boot grace plus CLEAR_PASSES when the restart fixed the incident", async () => {
    const h = makeHarness({ alerts: [], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: persisted }) });
    await h.notifier.start();
    await h.notifier.stop();
    // Absent from pass one, but absences inside the grace do not count.
    let now = await h.passes(T0, GRACE_PASSES);
    expect(h.transport.sent).toHaveLength(0);
    // The first snapshot built past the grace starts the CLEAR_PASSES count.
    now = await h.passes(now + STEP, OPS_NOTIFY_CLEAR_PASSES - 1);
    expect(h.transport.sent).toHaveLength(0);
    await h.pass(now + STEP);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].kind).toBe("cleared");
    expect(h.transport.sent[0].body).toMatch(/CLEARED \(after 5h \d+m\):/);
    expect(OPS_NOTIFY_RESTORE_GRACE_MS).toBe(INGEST_STALL_MS + 2 * OPS_NOTIFY_POLL_MS);
  });

  it("restart during an ingestion stall: the re-arming stall critical is neither CLEARED nor re-paged", async () => {
    // The 08-12 outcome rules come from process-local OutcomeStallTrackers
    // whose first observation seeds the clock, so after a restart the alert is
    // structurally absent for INGEST_STALL_MS even though ingestion is still
    // stopped. Four early absences must not read as a recovery.
    const h = makeHarness({
      alerts: [],
      meta: memoryMeta({
        [META_OPS_NOTIFY_STATE]: persistedFor([
          { alert: DEX_STOPPED, firstSeenAt: T0 - 2 * HOUR, notifiedAt: T0 - 2 * HOUR },
        ]),
      }),
    });
    await h.notifier.start();
    await h.notifier.stop();
    // Absent while the tracker re-arms — well past CLEAR_PASSES worth of passes.
    const rearmPasses = Math.floor(INGEST_STALL_MS / STEP) + 1;
    expect(rearmPasses).toBeGreaterThan(OPS_NOTIFY_CLEAR_PASSES);
    let now = await h.passes(T0, rearmPasses);
    expect(h.transport.sent).toHaveLength(0);
    // The tracker crosses INGEST_STALL_MS and the identical rule returns.
    h.alerts = [DEX_STOPPED];
    now = await h.passes(now + STEP, 10);
    expect(h.transport.sent).toHaveLength(0);
    expect(h.notifier.status().active).toEqual([
      expect.objectContaining({ component: "indexer", headline: "DEX ingestion stopped", since: T0 - 2 * HOUR }),
    ]);
    // And once re-sighted it is an ordinary tracked entry: a real recovery
    // clears on the normal schedule with the original onset as its start.
    h.alerts = [];
    now = await h.passes(now + STEP, OPS_NOTIFY_CLEAR_PASSES - 1);
    expect(h.transport.sent).toHaveLength(0);
    await h.pass(now + STEP);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].kind).toBe("cleared");
    expect(h.transport.sent[0].body).toMatch(/CLEARED \(after 2h \d+m\):\n - indexer: DEX ingestion stopped/);
  });

  it("a restored entry re-sighted inside the grace clears on the normal schedule when it vanishes", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: persisted }) });
    await h.notifier.start();
    await h.notifier.stop();
    let now = await h.passes(T0, 2);
    h.alerts = [];
    now = await h.passes(now + STEP, OPS_NOTIFY_CLEAR_PASSES - 1);
    expect(h.transport.sent).toHaveLength(0);
    await h.pass(now + STEP);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].kind).toBe("cleared");
    expect(now + STEP).toBeLessThan(T0 + OPS_NOTIFY_RESTORE_GRACE_MS);
  });

  it("holds an overdue reminder for a restored entry until it is re-sighted", async () => {
    const overdue = persistedFor([
      { alert: STALE_HEAD, firstSeenAt: T0 - 30 * HOUR, notifiedAt: T0 - 30 * HOUR },
    ]);
    // Not re-sighted: no STILL CRITICAL for a condition this process has never
    // seen — it is CLEARED after the grace like any other absent restored entry.
    const gone = makeHarness({ alerts: [], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: overdue }) });
    await gone.notifier.start();
    await gone.notifier.stop();
    await gone.passes(T0, GRACE_PASSES + OPS_NOTIFY_CLEAR_PASSES + 2);
    expect(gone.transport.sent.map((m) => m.kind)).toEqual(["cleared"]);

    // Re-sighted on the third pass: the overdue reminder goes out right then.
    const back = makeHarness({ alerts: [], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: overdue }) });
    await back.notifier.start();
    await back.notifier.stop();
    await back.passes(T0, 2);
    expect(back.transport.sent).toHaveLength(0);
    back.alerts = [STALE_HEAD];
    await back.pass(T0 + 2 * STEP);
    expect(back.transport.sent.map((m) => m.kind)).toEqual(["reminder"]);
    expect(back.transport.sent[0].body).toMatch(/STILL CRITICAL \(since 1d 6h\):/);
  });

  it("discards state announced to a different destination so the new one gets the onset", async () => {
    // The documented rollout: watch the state machine with OPS_NOTIFY_FORMAT=log
    // first, then point it at a real channel. The dry run's "sent" record must
    // not silence the real destination for an incident it never heard of.
    const dryRun = persistedFor(
      [{ alert: STALE_HEAD, firstSeenAt: T0 - 5 * HOUR, notifiedAt: T0 - HOUR }],
      { format: "log", targetHost: "(log only)" },
    );
    const h = makeHarness({ alerts: [STALE_HEAD], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: dryRun }) });
    await h.notifier.start();
    await h.notifier.stop();
    expect(h.notifier.status().active).toHaveLength(0);
    expect(h.logs.some((l) => l.level === "info" && /different destination/.test(l.message))).toBe(true);
    await h.passes(T0, OPS_NOTIFY_CONFIRM_PASSES);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].kind).toBe("critical");
    expect(h.transport.sent[0].body).toContain(" - rpc: CHAIN HEAD IS STALE");
    // The record is now this destination's.
    expect(JSON.parse(h.meta.store.get(META_OPS_NOTIFY_STATE)!)).toMatchObject({
      format: "generic",
      targetHost: "hooks.example.test",
    });

    // Same format, different webhook host (test channel → real channel): same rule.
    const otherHost = persistedFor(
      [{ alert: STALE_HEAD, firstSeenAt: T0 - 5 * HOUR, notifiedAt: T0 - HOUR }],
      { targetHost: "hooks.other.test" },
    );
    const h2 = makeHarness({ alerts: [STALE_HEAD], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: otherHost }) });
    await h2.notifier.start();
    await h2.notifier.stop();
    expect(h2.notifier.status().active).toHaveLength(0);
    await h2.passes(T0, OPS_NOTIFY_CONFIRM_PASSES);
    expect(h2.transport.sent).toHaveLength(1);

    // A record from before the destination tag existed (v1) is not trusted either.
    const untagged = persistedFor(
      [{ alert: STALE_HEAD, firstSeenAt: T0 - 5 * HOUR, notifiedAt: T0 - HOUR }],
      { v: 1 },
    );
    const h3 = makeHarness({ alerts: [STALE_HEAD], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: untagged }) });
    await h3.notifier.start();
    await h3.notifier.stop();
    expect(h3.notifier.status().active).toHaveLength(0);
  });

  it("ignores malformed or foreign persisted state and a failing meta store", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: "{not json" }) });
    await h.notifier.start();
    await h.notifier.stop();
    expect(h.notifier.status().active).toHaveLength(0);
    // A meta that throws on both read and write degrades to in-memory state.
    const broken: IExplorerMeta = {
      get: async () => {
        throw new Error("pg down");
      },
      set: async () => {
        throw new Error("pg down");
      },
      getNumber: async () => undefined,
      setNumber: async () => {},
    };
    const h2 = makeHarness({ alerts: [STALE_HEAD], meta: broken as never });
    await h2.notifier.start();
    await h2.notifier.stop();
    await h2.passes(T0, 2);
    expect(h2.transport.sent).toHaveLength(1);
    expect(h2.logs.filter((l) => l.level === "warn" || l.level === "error")).toHaveLength(0);
  });
});

describe("OpsNotifier disabled, no snapshot and heartbeat", () => {
  it("never reads the cache when disabled or when there is no transport", async () => {
    const off = makeHarness({ alerts: [STALE_HEAD], config: { enabled: false } });
    await off.notifier.start();
    await off.passes(T0, 3);
    expect(off.snapshotCalls).toBe(0);
    expect(off.notifier.available).toBe(false);
    expect(off.notifier.status()).toMatchObject({ enabled: false, format: "generic", active: [] });
    expect(off.logs.some((l) => /disabled/.test(l.message))).toBe(true);

    const noTransport = makeHarness({ alerts: [STALE_HEAD], transport: null });
    await noTransport.notifier.start();
    await noTransport.passes(T0, 3);
    expect(noTransport.snapshotCalls).toBe(0);
    expect(noTransport.notifier.available).toBe(false);
    expect(noTransport.notifier.status()).toMatchObject({ enabled: false, format: null, targetHost: null });
    expect((await noTransport.notifier.sendTest()).ok).toBe(false);
  });

  it("does nothing while no snapshot has been built — no page, no heartbeat, one warn line", async () => {
    // The notifier is a cache reader only: it must never start a build, so
    // with nothing else building (monitor off) it can only say so.
    const h = makeHarness({
      alerts: [STALE_HEAD],
      noSnapshot: true,
      config: { heartbeatUrl: "https://hc.example.test/ping/abc" },
    });
    await h.passes(T0, OPS_NOTIFY_NO_SNAPSHOT_WARN_PASSES + 4);
    expect(h.snapshotCalls).toBe(OPS_NOTIFY_NO_SNAPSHOT_WARN_PASSES + 4);
    expect(h.transport.sent).toHaveLength(0);
    expect(h.heartbeatCalls).toEqual([]);
    expect(h.notifier.status().active).toHaveLength(0);
    const warns = h.logs.filter((l) => l.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0].message).toMatch(/no cached metrics snapshot/);
  });

  it("pings the heartbeat at most once per HEARTBEAT_MIN_MS, only after a readable snapshot, swallowing rejections", async () => {
    const h = makeHarness({
      alerts: [],
      config: { heartbeatUrl: "https://hc.example.test/ping/abc" },
      heartbeatRejects: true,
    });
    await h.passes(T0, 5); // 0, 30, 60, 90, 120s
    expect(h.heartbeatCalls).toEqual([T0, T0 + 2 * STEP, T0 + 4 * STEP]);
    expect(OPS_NOTIFY_HEARTBEAT_MIN_MS).toBe(60_000);
    // Rejections are debug-only.
    await Promise.resolve();
    expect(h.logs.filter((l) => l.level === "warn" || l.level === "error")).toHaveLength(0);

    const broken = makeHarness({
      alerts: [],
      config: { heartbeatUrl: "https://hc.example.test/ping/abc" },
      snapshotThrows: true,
    });
    await broken.passes(T0, 5);
    expect(broken.heartbeatCalls).toEqual([]);

    const disabled = makeHarness({
      alerts: [],
      config: { enabled: false, heartbeatUrl: "https://hc.example.test/ping/abc" },
    });
    await disabled.passes(T0, 5);
    expect(disabled.heartbeatCalls).toEqual([]);
  });

  it("status() never carries the webhook URL", () => {
    const h = makeHarness({ alerts: [] });
    const json = JSON.stringify(h.notifier.status());
    expect(json).not.toContain("secret-token");
    expect(json).toContain("hooks.example.test");
  });
});

/** Let queued promise chains (a held pass, a queued swap) run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class FakeChannel implements OpsNotifyChannelTransport {
  public readonly sent: OpsNotifyMessage[] = [];
  constructor(
    public readonly channelId: string,
    public readonly format: OpsNotifyWireFormat,
    public readonly targetHost: string,
    public result: OpsSendResult = { ok: true },
  ) {}
  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    this.sent.push(message);
    return this.result;
  }
}

const NO_PROBES: OpsNotifyProbes = {
  discord: async () => ({ ok: true }),
  telegram: async () => ({ ok: true }),
};

describe("OpsNotifier runtime config (applyConfig and the per-pass re-read)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("arms its timers while disabled, so an enable found by the per-pass re-read pages without a restart", async () => {
    vi.useFakeTimers();
    const f = transportFactory();
    let refreshes = 0;
    const h: Harness = makeHarness({
      alerts: [STALE_HEAD],
      config: { enabled: false },
      transport: null,
      options: {
        buildTransport: f.build,
        startDelayMs: 1_000,
        pollMs: 1_000,
        refreshConfig: async () => {
          refreshes += 1;
          if (refreshes === 2) void h.notifier.applyConfig(CONFIG_A);
        },
      },
    });
    await h.notifier.start();
    expect(h.notifier.available).toBe(false);
    expect(h.logs.some((l) => /disabled/.test(l.message))).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000); // pass 1: still off, but the re-read ran
    expect(refreshes).toBe(1);
    expect(h.snapshotCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000); // pass 2: the re-read enables it — first sighting
    expect(h.notifier.available).toBe(true);
    const t = f.latest("hooks.example.test")!;
    expect(t.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000); // pass 3: CONFIRM_PASSES consecutive sightings
    expect(t.sent.map((m) => m.kind)).toEqual(["critical"]);
    expect(OPS_NOTIFY_CONFIRM_PASSES).toBe(2);
    await h.notifier.stop();
  });

  it("a destination change drops the announced set and re-pages a still-burning critical there within CONFIRM_PASSES", async () => {
    const f = transportFactory();
    const h = makeHarness({ alerts: [STALE_HEAD], options: { buildTransport: f.build } });
    await h.notifier.start();
    await h.notifier.stop();
    let now = await h.passes(T0, OPS_NOTIFY_CONFIRM_PASSES);
    expect(h.transport.sent.map((m) => m.kind)).toEqual(["critical"]);
    expect(h.notifier.status().active).toHaveLength(1);

    await h.notifier.applyConfig(CONFIG_B);
    expect(h.notifier.status()).toMatchObject({ targetHost: "hooks.other.test", active: [], configPending: false });
    // The persisted record is tagged with the old destination, so it is not inherited.
    expect(h.logs.some((l) => /different destination/.test(l.message))).toBe(true);
    const b = f.latest("hooks.other.test")!;
    now = await h.passes(now + STEP, OPS_NOTIFY_CONFIRM_PASSES - 1);
    expect(b.sent).toHaveLength(0);
    await h.pass(now + STEP);
    expect(b.sent.map((m) => m.kind)).toEqual(["critical"]);
    expect(b.sent[0].body).toContain(" - rpc: CHAIN HEAD IS STALE");
    expect(h.transport.sent).toHaveLength(1);
    expect(JSON.parse(h.meta.store.get(META_OPS_NOTIFY_STATE)!)).toMatchObject({ targetHost: "hooks.other.test" });

    // Disabling and re-enabling the SAME destination restores its announced set: no re-page.
    await h.notifier.applyConfig({ ...CONFIG_B, enabled: false });
    expect(h.notifier.status()).toMatchObject({ enabled: false, active: [] });
    await h.notifier.applyConfig(CONFIG_B);
    expect(h.notifier.status().active).toEqual([expect.objectContaining({ component: "rpc" })]);
    const again = f.latest("hooks.other.test")!;
    await h.passes(now + 2 * STEP, 5);
    expect(again.sent).toHaveLength(0);
  });

  it("keeps the announced state when the destination is unchanged (a remindHours edit)", async () => {
    const f = transportFactory();
    const h = makeHarness({ alerts: [STALE_HEAD], options: { buildTransport: f.build } });
    await h.notifier.start();
    await h.notifier.stop();
    let now = await h.passes(T0, 2);
    expect(h.transport.sent).toHaveLength(1);

    await h.notifier.applyConfig({ ...CONFIG_A, remindHours: 2 });
    const rebuilt = f.latest("hooks.example.test")!;
    expect(rebuilt).not.toBe(h.transport);
    expect(h.notifier.status().active).toEqual([expect.objectContaining({ since: T0 })]);
    expect(h.logs.some((l) => /different destination/.test(l.message))).toBe(false);
    now = await h.passes(now + STEP, 10);
    expect(rebuilt.sent).toHaveLength(0);
    // The new remindHours is live: STILL CRITICAL two hours after the onset.
    await h.pass(T0 + STEP + 2 * HOUR);
    expect(rebuilt.sent.map((m) => m.kind)).toEqual(["reminder"]);
    expect(now).toBeLessThan(T0 + STEP + 2 * HOUR);
  });

  it("never swaps inside a pass: a change arriving mid-delivery applies right after that pass", async () => {
    const f = transportFactory();
    const h = makeHarness({ alerts: [STALE_HEAD], options: { buildTransport: f.build } });
    await h.pass(T0);
    let release!: () => void;
    h.transport.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = h.pass(T0 + STEP); // the onset page, held open inside send()
    await flush();
    const applied = h.notifier.applyConfig(CONFIG_B);
    await flush();
    expect(h.notifier.status()).toMatchObject({ targetHost: "hooks.example.test", configPending: true });
    expect(f.built).toHaveLength(0);

    release();
    await inFlight;
    await applied;
    // The page in flight completed on the destination it started on...
    expect(h.transport.sent.map((m) => m.kind)).toEqual(["critical"]);
    // ...and the swap landed after it.
    expect(h.notifier.status()).toMatchObject({ targetHost: "hooks.other.test", configPending: false, active: [] });
  });

  it("a destination change resets the backoff, so the new destination is tried at once", async () => {
    const f = transportFactory();
    const h = makeHarness({ alerts: [STALE_HEAD], options: { buildTransport: f.build } });
    h.transport.results = [{ ok: false, status: 404, detail: "http 404" }];
    let now = await h.passes(T0, 2); // first attempt fails → 30s
    for (const wait of [30_000, 60_000, 120_000, 240_000]) {
      now += wait;
      await h.pass(now); // each attempt fails and doubles: next attempt 480s out
    }
    expect(h.notifier.status().lastSendError).toBe("http 404");

    await h.notifier.applyConfig(CONFIG_B);
    expect(h.notifier.status().lastSendError).toBeNull();
    const b = f.latest("hooks.other.test")!;
    await h.passes(now + STEP, OPS_NOTIFY_CONFIRM_PASSES);
    expect(b.sent.map((m) => m.kind)).toEqual(["critical"]);
  });

  it("re-reads the stored record every pass: applies a change written elsewhere, holds its stance while meta errors", async () => {
    const dcUrl = `https://discord.com/api/webhooks/112233445566778899/${"Zq7Kx2Lm9Pw4Rt6Yb1Nc8Vd3Hs5Jf0Ga".repeat(2)}`;
    const env: OpsNotifyConfig = { ...CONFIG_A };
    const keys = resolveOpsNotifyKeys({ ...env, configKey: Buffer.alloc(32, 3).toString("base64") }, undefined);
    const shared = memoryMeta();
    let metaDown = false;
    const flaky: IExplorerMeta = {
      ...shared,
      get: async (key) => {
        if (metaDown) throw new Error("pg down");
        return shared.get(key);
      },
    };
    const posts: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      posts.push(String(url));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const { logger } = recordingLogger();
    const store = new OpsNotifyConfigStore(flaky, env, keys, logger, { probes: NO_PROBES });
    const h = makeHarness({
      alerts: [STALE_HEAD],
      options: {
        buildTransport: (c) => buildOpsNotifyTransport(c, logger, fetchImpl),
        refreshConfig: () => store.refresh(),
      },
    });
    bindOpsNotifyControl(h.notifier, store);

    // Another process saves a Discord-only record.
    const stamp = { now: T0, updatedBy: "dashboard" };
    const saved = applyOpsNotifyPatch(undefined, { enabled: true, discord: { enabled: true, webhookUrl: dcUrl } }, env, keys, stamp);
    if (!saved.ok) throw new Error("fixture record did not build");
    await shared.set(META_OPS_NOTIFY_CONFIG, saved.raw);
    await h.pass(T0);
    expect(h.notifier.status()).toMatchObject({ enabled: true, format: "discord", targetHost: "discord.com" });
    expect(store.current.source).toBe("meta");

    // Meta starts failing and, meanwhile, the record is switched off: the
    // notifier holds the stance it has and keeps paging.
    metaDown = true;
    const off = applyOpsNotifyPatch(saved.raw, { enabled: false }, env, keys, stamp);
    if (!off.ok) throw new Error("fixture record did not build");
    await shared.set(META_OPS_NOTIFY_CONFIG, off.raw);
    const now = await h.passes(T0 + STEP, 3);
    expect(h.notifier.status()).toMatchObject({ enabled: true, format: "discord" });
    expect(posts.filter((u) => u === dcUrl)).toHaveLength(1);
    expect(h.transport.sent).toHaveLength(0);

    // Meta recovers: the next pass applies the change.
    metaDown = false;
    await h.pass(now + STEP);
    expect(h.notifier.status()).toMatchObject({ enabled: false, format: null });
  });
});

describe("OpsNotifier test pages, delivery ring and heartbeat-only", () => {
  it("sends a test page to one named channel of a fan-out and records it per channel and in the ring", async () => {
    const discord = new FakeChannel("112233445566778899@discord.com", "discord", "discord.com");
    const telegram = new FakeChannel("7123456789/-1001234567890@api.telegram.org", "telegram", "api.telegram.org");
    const fanout = new FanoutTransport([discord, telegram], () => T0);
    const h = makeHarness({ alerts: [], options: { buildTransport: () => fanout } });
    await h.notifier.applyConfig(CONFIG_A);

    const r = await h.notifier.sendTest("telegram");
    expect(r).toEqual({ ok: true, channels: [{ channelId: telegram.channelId, format: "telegram", ok: true }] });
    expect(discord.sent).toHaveLength(0);
    expect(telegram.sent.map((m) => m.kind)).toEqual(["test"]);
    const st = h.notifier.status();
    expect(st.channels.find((c) => c.format === "telegram")!.lastResult).toMatchObject({ ok: true, at: T0 });
    expect(st.channels.find((c) => c.format === "discord")!.lastResult).toBeNull();
    expect(st.deliveries).toEqual([{ at: T0, kind: "test", ok: true }]);

    // Every channel, one failing: per-channel rows and an overall failure.
    discord.result = { ok: false, status: 404, detail: "http 404 — discord 10015 — Unknown Webhook" };
    const all = await h.notifier.sendTest();
    expect(all.ok).toBe(false);
    expect(all.channels.map((c) => [c.format, c.ok])).toEqual([
      ["discord", false],
      ["telegram", true],
    ]);
    expect(all.detail).toContain("112233445566778899@discord.com: http 404");
    // Paging state untouched by tests.
    expect(h.notifier.status()).toMatchObject({ lastSentAt: null, lastSendError: null });
  });

  it("refuses a test page to a channel that is not configured, and any test while disabled", async () => {
    const h = makeHarness({ alerts: [] });
    expect(await h.notifier.sendTest("discord")).toMatchObject({ ok: false, refused: "no-such-channel", channels: [] });
    expect(h.transport.sent).toHaveLength(0);
    const off = makeHarness({ alerts: [], config: { enabled: false } });
    expect(await off.notifier.sendTest()).toMatchObject({ ok: false, refused: "disabled" });
  });

  it("keeps the last DELIVERY_RING attempts newest first, with details clamped", async () => {
    const h = makeHarness({ alerts: [] });
    h.transport.results = [{ ok: false, status: 500, detail: `upstream said ${"x".repeat(500)}` }];
    for (let i = 0; i < OPS_NOTIFY_DELIVERY_RING + 5; i++) await h.notifier.sendTest();
    const { deliveries } = h.notifier.status();
    expect(deliveries).toHaveLength(OPS_NOTIFY_DELIVERY_RING);
    for (const d of deliveries) {
      expect(d).toMatchObject({ kind: "test", ok: false });
      expect(d.detail!.length).toBeLessThanOrEqual(120);
    }
    // Pages land in the ring too.
    const p = makeHarness({ alerts: [STALE_HEAD] });
    await p.passes(T0, 2);
    expect(p.notifier.status().deliveries).toEqual([{ at: T0 + STEP, kind: "critical", ok: true }]);
  });

  it("pings the heartbeat with the switch on and no destination (a heartbeat-only setup)", async () => {
    const h = makeHarness({
      alerts: [STALE_HEAD],
      transport: null,
      config: { webhookUrl: undefined, format: undefined, heartbeatUrl: "https://hc.example.test/ping/abc" },
    });
    await h.passes(T0, 3);
    expect(h.heartbeatCalls).toEqual([T0, T0 + 2 * STEP]);
    expect(h.notifier.status()).toMatchObject({ enabled: false, heartbeat: true, active: [] });
  });
});

describe("alertFingerprint", () => {
  const critical = (component: string, message: string): Alert => ({ level: "critical", component, message });

  it("maps every MetricsService critical shape to one stable key across numeric variants", () => {
    const cases: Array<[Alert[], string]> = [
      [
        [
          critical("rpc", "CHAIN HEAD IS STALE — the node's newest block is 7m old. The node has stopped following the chain"),
          critical("rpc", "CHAIN HEAD IS STALE — the node's newest block is 5d 19h old. The node has stopped following the chain"),
          critical("rpc", "CHAIN HEAD IS STALE — the node's newest block is 4h 12m old."),
        ],
        "critical|rpc|CHAIN HEAD IS STALE",
      ],
      [
        [
          critical("indexer", "Indexer is 1,234 blocks behind head — far past the 3,000-block skip-ahead valve (self-healing is losing)"),
          critical("indexer", "Indexer is 1,234,567 blocks behind head — far past the 3,000-block skip-ahead valve (self-healing is losing)"),
        ],
        "critical|indexer|Indexer is # blocks behind head",
      ],
      [
        [
          critical("explorer", "Explorer is 12,000 blocks behind head — multiples past its fast-forward band (self-healing is losing)"),
          critical("explorer", "Explorer is 999 blocks behind head — multiples past its fast-forward band (self-healing is losing)"),
        ],
        "critical|explorer|Explorer is # blocks behind head",
      ],
      [
        [
          critical("explorer", "Explorer ingestion stopped — no blocks committed in 4m while 5,000 blocks behind head (watermark motion is not ingestion)"),
          critical("explorer", "Explorer ingestion stopped — no blocks committed in 9m while 6,000 blocks behind head (watermark motion is not ingestion)"),
        ],
        "critical|explorer|Explorer ingestion stopped",
      ],
      [
        [
          critical("indexer", "DEX ingestion stopped — 0 blocks/min for 4m while 5,000 blocks behind head"),
          critical("indexer", "DEX ingestion stopped — 0 blocks/min for 9m while 6,000 blocks behind head"),
        ],
        "critical|indexer|DEX ingestion stopped",
      ],
      [
        [
          critical("monitor", "Metrics snapshot is STALE — dashboards are showing data from 2m ago (snapshot builder dead or wedged)"),
          critical("monitor", "Metrics snapshot is STALE — dashboards are showing data from 1020m ago (snapshot builder dead or wedged)"),
        ],
        "critical|monitor|Metrics snapshot is STALE",
      ],
      [
        [
          critical("process", "Event-loop p99 delay is 640ms — ingestion may stall"),
          critical("process", "Event-loop p99 delay is 1200ms — ingestion may stall"),
        ],
        "critical|process|Event-loop p# delay is #ms",
      ],
      [
        [
          critical("swap", "Swap success rate is 62% (19 failures)"),
          critical("swap", "Swap success rate is 40% (7 failures)"),
        ],
        "critical|swap|Swap success rate is #% (# failures)",
      ],
      [
        [
          critical("swap", "Uniswap API peak hit 8 RPS (budget 6 RPS) — bursts are at the key limit"),
          critical("swap", "Uniswap API peak hit 11 RPS (budget 6 RPS) — bursts are at the key limit"),
        ],
        "critical|swap|Uniswap API peak hit # RPS (budget # RPS)",
      ],
      [
        [
          critical("traffic", "Critical traffic load — 9000 req/min (pressure: critical)"),
          critical("traffic", "Critical traffic load — 12000 req/min (pressure: high)"),
        ],
        "critical|traffic|Critical traffic load",
      ],
      [
        [
          critical("traffic", "Single client origin holds 61% of traffic (possible flood / DDoS from one source)"),
          critical("traffic", "Single client origin holds 88% of traffic (possible flood / DDoS from one source)"),
        ],
        "critical|traffic|Single client origin holds #% of traffic (possible flood / DDoS from one source)",
      ],
    ];
    for (const [variants, key] of cases) {
      for (const variant of variants) expect(alertFingerprint(variant)).toBe(key);
    }
    // Every shape is distinct from every other.
    expect(new Set(cases.map(([, key]) => key)).size).toBe(cases.length);
  });

  it("keeps warn and critical of the same headline apart — escalation is an onset, de-escalation a clear", () => {
    const warn: Alert = { level: "warn", component: "indexer", message: "Indexer is 800 blocks behind head (skip-ahead valve fires at 3,000)" };
    const crit: Alert = { level: "critical", component: "indexer", message: "Indexer is 9,000 blocks behind head — far past the 3,000-block skip-ahead valve" };
    expect(alertFingerprint(warn)).toBe("warn|indexer|Indexer is # blocks behind head (skip-ahead valve fires at #)");
    expect(alertFingerprint(crit)).toBe("critical|indexer|Indexer is # blocks behind head");
    expect(alertFingerprint(warn)).not.toBe(alertFingerprint(crit));
  });
});
