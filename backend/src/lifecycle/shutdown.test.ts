import { createRequire } from "node:module";
import { join } from "node:path";

import Sqlite from "better-sqlite3";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { EventDispatcher } from "../indexer/EventDispatcher";
import { LiquidityIndexer } from "../indexers/liquidity/LiquidityIndexer";
import type { ILifecycle } from "../interfaces";
import { RecordingLogger } from "../test/kit";
import type { DecodedEvent } from "../types";
import { BackgroundWork } from "./BackgroundWork";
import {
  isShutdownError,
  planShutdown,
  runShutdown,
  SHUTDOWN_CLOSE_MS,
  SHUTDOWN_DRAIN_MS,
  SHUTDOWN_SINK_MIN_MS,
  type ShutdownStep,
} from "./shutdown";

const POOL_CLOSED = "Cannot use a pool after calling end on the pool";

/** A promise the test resolves by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** A stand-in for a pg pool: once closed, every query fails the way pg-pool does. */
class FakePool {
  public closed = false;
  public readonly queries: string[] = [];
  public readonly afterClose: string[] = [];

  public async query(sql: string): Promise<void> {
    if (this.closed) {
      this.afterClose.push(sql);
      throw new Error(POOL_CLOSED);
    }
    this.queries.push(sql);
  }

  public async close(): Promise<void> {
    this.closed = true;
  }
}

/**
 * The shape of a production job after this change: an interval tick that
 * reads, waits on something slow (an RPC call, a big statement), then writes.
 */
class TickingJob implements ILifecycle {
  private readonly background = new BackgroundWork();
  private timer: NodeJS.Timeout | undefined;
  public readonly entered = gate();

  constructor(
    private readonly pool: FakePool,
    private readonly slow: Promise<void>,
    private readonly logger: RecordingLogger,
  ) {}

  public async start(): Promise<void> {
    this.timer = setInterval(() => this.background.run(() => this.tick()), 5);
  }

  public async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.background.settle();
  }

  private ticking = false;

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.pool.query("read");
      this.entered.open();
      await this.slow;
      await this.pool.query("write");
    } catch (err) {
      this.background.logFailure(this.logger, "error", "tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.ticking = false;
    }
  }
}

describe("runShutdown", () => {
  it("closes the pools last: after every component, then every sink, has stopped", async () => {
    const order: string[] = [];
    const logger = new RecordingLogger();
    const slowStop = (name: string, ms: number): ShutdownStep => ({
      name,
      stop: async () => {
        order.push(`${name}:signalled`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        order.push(`${name}:stopped`);
      },
    });

    const result = await runShutdown(
      {
        components: [slowStop("Poller", 30), slowStop("GapReplayer", 10)],
        sinks: [slowStop("SwapIndexer", 5)],
        close: [{ name: "PgDatabase", stop: () => void order.push("pool:closed") }],
      },
      logger,
    );

    // Both components get the signal at once, in plan order, before either finishes.
    expect(order.slice(0, 2)).toEqual(["Poller:signalled", "GapReplayer:signalled"]);
    // The sink is stopped only once both producers are done, and the pool after it.
    expect(order.indexOf("SwapIndexer:signalled")).toBeGreaterThan(order.indexOf("Poller:stopped"));
    expect(order.indexOf("SwapIndexer:signalled")).toBeGreaterThan(order.indexOf("GapReplayer:stopped"));
    expect(order.at(-1)).toBe("pool:closed");
    expect(order.indexOf("pool:closed")).toBeGreaterThan(order.indexOf("SwapIndexer:stopped"));
    expect(result.unfinished).toEqual([]);
    expect(result.unclosed).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
    expect(logger.at("error")).toEqual([]);
  });

  it("lets a job's in-flight tick finish against an open pool; a clean stop logs no error", async () => {
    const pool = new FakePool();
    const logger = new RecordingLogger();
    const slow = gate();
    const job = new TickingJob(pool, slow.promise, logger);
    await job.start();
    await job.entered.promise; // the tick has read and is waiting on its slow step

    setTimeout(slow.open, 40);
    const result = await runShutdown(
      { components: [{ name: "TickingJob", stop: () => job.stop() }], sinks: [], close: [{ name: "PgDatabase", stop: () => pool.close() }] },
      logger,
    );

    expect(pool.queries).toEqual(["read", "write"]);
    expect(pool.afterClose).toEqual([]);
    expect(pool.closed).toBe(true);
    expect(result.unfinished).toEqual([]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
  });

  it("spends at most the drain budget, then closes under what still runs, names it, and stays quiet", async () => {
    const pool = new FakePool();
    const logger = new RecordingLogger();
    const slow = gate();
    const job = new TickingJob(pool, slow.promise, logger);
    await job.start();
    await job.entered.promise;

    const started = Date.now();
    const result = await runShutdown(
      { components: [{ name: "TickingJob", stop: () => job.stop() }], sinks: [], close: [{ name: "PgDatabase", stop: () => pool.close() }] },
      logger,
      { drainMs: 30, sinkMinMs: 0, closeMs: 30 },
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.unfinished).toEqual(["TickingJob"]);
    expect(pool.closed).toBe(true);
    expect(logger.at("warn").map((l) => l.meta?.stillRunning)).toEqual([["TickingJob"]]);

    // The tick that outlived the budget now meets the closed pool: a quiet stop.
    slow.open();
    await job.stop();
    expect(pool.afterClose).toEqual(["write"]);
    expect(logger.at("error")).toEqual([]);
    expect(logger.at("info").map((l) => [l.message, l.meta?.stopping])).toEqual([["tick failed", true]]);
  });

  it("gives the sinks their floor when the components finished just inside the budget", async () => {
    const logger = new RecordingLogger();
    let flushed = false;
    const result = await runShutdown(
      {
        components: [{ name: "LogPoller", stop: () => new Promise<void>((resolve) => setTimeout(resolve, 40)) }],
        sinks: [
          {
            name: "SwapIndexer",
            stop: async () => {
              await new Promise((resolve) => setTimeout(resolve, 60));
              flushed = true;
            },
          },
        ],
        close: [],
      },
      logger,
      { drainMs: 50, sinkMinMs: 500, closeMs: 10 },
    );
    expect(flushed).toBe(true);
    expect(result.unfinished).toEqual([]);
    expect(logger.at("warn")).toEqual([]);
  });

  it("after an overrun leaves the sinks unflushed and still waits for the detached work", async () => {
    // A component still running at the deadline may be mid-window. What the
    // sinks hold then belongs to a window whose watermark has not moved, so it
    // replays, and a stop-flush would split that window across two commits.
    const logger = new RecordingLogger();
    const stopped: string[] = [];
    const result = await runShutdown(
      {
        components: [{ name: "LogPoller", stop: () => new Promise<void>(() => {}) }],
        sinks: [{ name: "SwapIndexer", stop: () => void stopped.push("SwapIndexer") }],
        detached: [
          {
            name: "LaunchSynthesizer",
            stop: async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              stopped.push("LaunchSynthesizer");
            },
          },
        ],
        close: [],
      },
      logger,
      { drainMs: 10, sinkMinMs: 500, closeMs: 10 },
    );
    expect(stopped).toEqual(["LaunchSynthesizer"]);
    expect(result.unfinished).toEqual(["LogPoller"]);
    expect(result.skippedSinks).toEqual(["SwapIndexer"]);
    expect(logger.at("warn").map((l) => [l.meta?.stillRunning, l.meta?.skippedSinks])).toEqual([
      [["LogPoller"], ["SwapIndexer"]],
    ]);
  });

  it("after an overrun no stop-flush races the straggler, so its watermark never lands ahead of its reserves", async () => {
    // The indexer role on a slow day: the live window W is still dispatching
    // when the drain budget runs out. LiquidityIndexer's stop-flush used to
    // take the reserves W had buffered so far and write them a pool at a
    // time. W then found the buffer empty at its own flush and wrote its
    // watermark past W, and the close cut the stop-flush: those pools kept
    // their pre-W reserves, which feed pricing, and nothing would replay W.
    const logger = new RecordingLogger();
    const pools = Array.from({ length: 400 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`);
    const db = {
      closed: false,
      reserves: new Set<string>(),
      watermark: undefined as number | undefined,
      missingAtWatermark: [] as string[],
    };
    /** A write on a slow disk. One still waiting when the pools close fails as pg-pool does. */
    const write = async (apply: () => void): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (db.closed) throw new Error(POOL_CLOSED);
      apply();
    };
    const liquidity = new LiquidityIndexer(
      { ensure: async (address: string) => ({ address }) } as never,
      { updateReserves: (address: string) => write(() => db.reserves.add(address)) } as never,
      logger,
    );
    const dispatcher = new EventDispatcher(logger);
    dispatcher.register(liquidity);

    // W: one Sync per pool, then a slow stretch (the node, or a dense
    // dispatch) that outlives the drain budget.
    const dispatched = gate();
    const resume = gate();
    const window = (async () => {
      for (const [i, pool] of pools.entries()) {
        await dispatcher.dispatch({
          event: "Sync",
          contract: pool,
          block: 100 + i,
          logIndex: 0,
          ts: 0,
          txHash: "0xtx",
          abi: "UniswapV2Pair",
          args: { reserve0: "1", reserve1: "2" },
        } as unknown as DecodedEvent);
      }
      dispatched.open();
      await resume.promise;
      await dispatcher.flush();
      // LogPoller.liveLoop: the watermark moves only after the window's own flush.
      await write(() => {
        db.missingAtWatermark = pools.filter((pool) => !db.reserves.has(pool));
        db.watermark = 100 + pools.length - 1;
      });
    })().catch(() => undefined); // cut by the close: the window replays on the next boot
    await dispatched.promise;

    const budget = { drainMs: 20, sinkMinMs: 300, closeMs: 50 };
    // W finishes just after the deadline, inside what used to be the sinks' floor.
    setTimeout(resume.open, budget.drainMs + 20);
    const result = await runShutdown(
      {
        components: [{ name: "LogPoller", stop: () => window }],
        sinks: [{ name: "LiquidityIndexer", stop: () => liquidity.stop() }],
        close: [{ name: "PgDatabase", stop: () => void (db.closed = true) }],
      },
      logger,
      budget,
    );
    await window;

    expect(db.missingAtWatermark).toEqual([]);
    // W replays whole on the next boot: neither its watermark nor any of its reserves landed.
    expect(db.watermark).toBeUndefined();
    expect(db.reserves.size).toBe(0);
    expect(result.unfinished).toEqual(["LogPoller"]);
    expect(logger.at("error")).toEqual([]);
  });

  it("logs a step that throws and goes on; a closed-store failure is not an error", async () => {
    const logger = new RecordingLogger();
    const closed: string[] = [];
    const result = await runShutdown(
      {
        components: [
          { name: "Broken", stop: () => Promise.reject(new Error("boom")) },
          { name: "LateFlush", stop: () => Promise.reject(new Error(POOL_CLOSED)) },
        ],
        sinks: [],
        close: [{ name: "PgDatabase", stop: () => void closed.push("pool") }],
      },
      logger,
    );
    expect(closed).toEqual(["pool"]);
    expect(result.unfinished).toEqual([]);
    expect(logger.at("error").map((l) => l.meta?.component)).toEqual(["Broken"]);
    expect(logger.at("info").map((l) => [l.meta?.component, l.meta?.stopping])).toEqual([["LateFlush", true]]);
  });

  it("bounds the close as well, so the process always exits", async () => {
    const logger = new RecordingLogger();
    const result = await runShutdown(
      { components: [], sinks: [], close: [{ name: "PgDatabase", stop: () => new Promise<void>(() => {}) }] },
      logger,
      { drainMs: 10, sinkMinMs: 0, closeMs: 20 },
    );
    expect(result.unclosed).toEqual(["PgDatabase"]);
    expect(logger.at("warn").map((l) => l.meta?.stillClosing)).toEqual([["PgDatabase"]]);
  });
});

describe("planShutdown", () => {
  /** A startable whose stop() takes `ms` and records when it was signalled and when it finished. */
  class Job implements ILifecycle {
    constructor(
      private readonly label: string,
      private readonly ms: number,
      private readonly order: string[],
    ) {}
    public async start(): Promise<void> {}
    public async stop(): Promise<void> {
      this.order.push(`${this.label}:signalled`);
      await new Promise((resolve) => setTimeout(resolve, this.ms));
      this.order.push(`${this.label}:stopped`);
    }
  }

  it("stops the sinks only once every other startable has stopped, each group newest first", async () => {
    // Application's plan: the feature indexers flush what the poller and the
    // gap replayer handed them, so they must not stop while those still run.
    const order: string[] = [];
    const reporter = new Job("reporter", 1, order);
    const swapIndexer = new Job("swapIndexer", 1, order);
    const v4Indexer = new Job("v4Indexer", 1, order);
    const poller = new Job("poller", 30, order);
    const replayer = new Job("replayer", 20, order);
    const plan = planShutdown([reporter, swapIndexer, v4Indexer, poller, replayer], [swapIndexer, v4Indexer], {
      components: [{ name: "LogoSweep", stop: () => void order.push("logoSweep:signalled") }],
      detached: [{ name: "Synthesis", stop: () => void order.push("synthesis:signalled") }],
      close: [{ name: "PgDatabase", stop: () => void order.push("pool:closed") }],
    });

    await runShutdown(plan, new RecordingLogger());

    const signalled = order.filter((e) => e.endsWith(":signalled"));
    expect(signalled).toEqual([
      "replayer:signalled",
      "poller:signalled",
      "reporter:signalled",
      "logoSweep:signalled",
      "v4Indexer:signalled",
      "swapIndexer:signalled",
      "synthesis:signalled",
    ]);
    expect(order.indexOf("v4Indexer:signalled")).toBeGreaterThan(order.indexOf("poller:stopped"));
    expect(order.indexOf("v4Indexer:signalled")).toBeGreaterThan(order.indexOf("replayer:stopped"));
    expect(order.at(-1)).toBe("pool:closed");
  });
});

describe("isShutdownError", () => {
  it("recognizes what pg-pool throws once end() was called", async () => {
    // Never connects: end() on an idle pool resolves at once.
    const pool = new Pool({ connectionString: "postgres://nest:nest@127.0.0.1:1/nest" });
    await pool.end();
    const err = await pool.query("SELECT 1").then(
      () => null,
      (e: unknown) => e,
    );
    expect(isShutdownError(err)).toBe(true);
    // As the dispatcher's batch error carries it on to the poller.
    expect(isShutdownError(new Error(`Dispatch of Swap@0xabc failed in SwapIndexer: ${POOL_CLOSED}`))).toBe(true);
  });

  it("recognizes what better-sqlite3 throws once close() was called", () => {
    const db = new Sqlite(":memory:");
    db.close();
    let err: unknown;
    try {
      db.prepare("SELECT 1");
    } catch (e) {
      err = e;
    }
    expect(isShutdownError(err)).toBe(true);
  });

  it("does not treat a dropped connection or a timeout as shutdown", () => {
    expect(isShutdownError(new Error("Connection terminated unexpectedly"))).toBe(false);
    expect(isShutdownError(new Error("timeout exceeded when trying to connect"))).toBe(false);
    expect(isShutdownError(undefined)).toBe(false);
  });
});

describe("pm2 kill_timeout", () => {
  it("leaves every app room for the drain, the sinks' floor and the pool close before SIGKILL", () => {
    const load = createRequire(__filename);
    const ecosystem = load(join(__dirname, "..", "..", "ecosystem.config.cjs")) as {
      apps: Array<{ name: string; kill_timeout?: number }>;
    };
    const needed = SHUTDOWN_DRAIN_MS + SHUTDOWN_SINK_MIN_MS + SHUTDOWN_CLOSE_MS;
    expect(ecosystem.apps.length).toBeGreaterThan(0);
    for (const app of ecosystem.apps) {
      // pm2's own default is 1600 ms: an app without the key is SIGKILLed mid-drain.
      expect(app.kill_timeout ?? 1_600, app.name).toBeGreaterThan(needed + 1_000);
    }
  });
});
