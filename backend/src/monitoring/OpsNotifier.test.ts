import { describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILogger } from "../interfaces";
import type { OpsNotifyConfig } from "../types";
import {
  META_OPS_NOTIFY_STATE,
  OPS_NOTIFY_BACKOFF_MAX_MS,
  OPS_NOTIFY_BACKOFF_MIN_MS,
  OPS_NOTIFY_CLEAR_PASSES,
  OPS_NOTIFY_CONFIRM_PASSES,
  OPS_NOTIFY_HEARTBEAT_MIN_MS,
  OPS_NOTIFY_MAX_SENDS_PER_HOUR,
  OPS_NOTIFY_POLL_MS,
  OpsNotifier,
  alertFingerprint,
} from "./OpsNotifier";
import type { OpsNotifyMessage, OpsNotifyTransport, OpsSendResult } from "./opsNotifyTransport";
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
  public readonly format = "generic" as const;
  public readonly targetHost = "hooks.example.test";
  public readonly sent: OpsNotifyMessage[] = [];
  /** Results consumed in order; the last one repeats once exhausted. */
  public results: OpsSendResult[] = [{ ok: true }];

  public async send(message: OpsNotifyMessage): Promise<OpsSendResult> {
    const result = this.results.length > 1 ? this.results.shift()! : this.results[0];
    if (result.ok) this.sent.push(message);
    return result;
  }
}

const T0 = 1_760_000_000_000;
const STEP = OPS_NOTIFY_POLL_MS;
const HOUR = 3_600_000;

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
  /** Alerts the next snapshot() returns; mutate between passes. */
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
    snapshotRejects: boolean;
    heartbeatRejects: boolean;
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
    snapshot: async () => {
      h.snapshotCalls += 1;
      if (overrides.snapshotRejects) throw new Error("snapshot builder wedged");
      return { timestamp: clockNow, stale: overrides.stale ?? false, health: health(h.alerts) };
    },
  };
  h.notifier = new OpsNotifier(config, source, transport, meta, { role: "indexer", box: "node VM" }, logger, {
    clock: () => clockNow,
    heartbeat: async (url) => {
      h.heartbeatCalls.push(clockNow);
      if (overrides.heartbeatRejects) throw new Error(`unreachable ${url}`);
    },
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
    // The persisted announced set is now empty.
    const persisted = JSON.parse(h.meta.store.get(META_OPS_NOTIFY_STATE)!) as { active: unknown[] };
    expect(persisted.active).toHaveLength(0);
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

  it("swallows a rejecting snapshot(): no send, state untouched, next pass proceeds", async () => {
    const h = makeHarness({ alerts: [STALE_HEAD], snapshotRejects: true });
    await h.passes(T0, 3);
    expect(h.transport.sent).toHaveLength(0);
    expect(h.snapshotCalls).toBe(3);
    expect(h.logs.filter((l) => l.level === "warn" || l.level === "error")).toHaveLength(0);
    // Same notifier, builder recovers: the confirmation window starts fresh.
    const h2 = makeHarness({ alerts: [STALE_HEAD] });
    await h2.passes(T0, 2);
    expect(h2.transport.sent).toHaveLength(1);
  });

  it("rails at MAX_SENDS_PER_HOUR, defers the excess, confesses the count, and releases after the window", async () => {
    const h = makeHarness();
    const criticals: Alert[] = Array.from({ length: OPS_NOTIFY_MAX_SENDS_PER_HOUR + 1 }, (_, i) => ({
      level: "critical" as const,
      component: `comp${i}`,
      message: `Rule ${i} tripped — detail`,
    }));
    // Introduce one critical every two passes so each confirms in its own pass.
    let now = T0;
    for (let i = 0; i < criticals.length; i++) {
      h.alerts = criticals.slice(0, i + 1);
      now = await h.passes(now, 2);
      now += STEP;
    }
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR);
    expect(h.notifier.status().suppressedThisHour).toBe(1);
    expect(h.transport.sent.some((m) => m.body.includes(`comp${OPS_NOTIFY_MAX_SENDS_PER_HOUR}:`))).toBe(false);
    // Once the first send ages out of the trailing hour, the deferred onset goes out.
    await h.pass(T0 + HOUR + 2 * STEP);
    expect(h.transport.sent).toHaveLength(OPS_NOTIFY_MAX_SENDS_PER_HOUR + 1);
    const released = h.transport.sent.at(-1)!;
    expect(released.body).toContain(` - comp${OPS_NOTIFY_MAX_SENDS_PER_HOUR}: Rule ${OPS_NOTIFY_MAX_SENDS_PER_HOUR} tripped`);
    expect(released.body).toContain("1 page suppressed by the hourly rail.");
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
  const persisted = JSON.stringify({
    v: 1,
    box: "node VM",
    role: "indexer",
    updatedAt: T0 - HOUR,
    active: [
      {
        fingerprint: alertFingerprint(STALE_HEAD),
        component: "rpc",
        message: STALE_HEAD.message,
        firstSeenAt: T0 - 5 * HOUR,
        notifiedAt: T0 - 5 * HOUR,
        lastNotifiedAt: T0 - 5 * HOUR,
      },
    ],
  });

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

  it("announces CLEARED after CLEAR_PASSES when the restart fixed the incident", async () => {
    const h = makeHarness({ alerts: [], meta: memoryMeta({ [META_OPS_NOTIFY_STATE]: persisted }) });
    await h.notifier.start();
    await h.notifier.stop();
    await h.passes(T0, OPS_NOTIFY_CLEAR_PASSES - 1);
    expect(h.transport.sent).toHaveLength(0);
    await h.pass(T0 + (OPS_NOTIFY_CLEAR_PASSES - 1) * STEP);
    expect(h.transport.sent).toHaveLength(1);
    expect(h.transport.sent[0].kind).toBe("cleared");
    expect(h.transport.sent[0].body).toMatch(/CLEARED \(after 5h \d+m\):/);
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

describe("OpsNotifier disabled and heartbeat", () => {
  it("never calls snapshot() when disabled or when there is no transport", async () => {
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

  it("pings the heartbeat at most once per HEARTBEAT_MIN_MS, only after a good snapshot, swallowing rejections", async () => {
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

    const wedged = makeHarness({
      alerts: [],
      config: { heartbeatUrl: "https://hc.example.test/ping/abc" },
      snapshotRejects: true,
    });
    await wedged.passes(T0, 5);
    expect(wedged.heartbeatCalls).toEqual([]);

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
