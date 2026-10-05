import { beforeEach, describe, expect, it } from "vitest";

import type { BackfillUpdate, IBackfillTracker, IngestGapRow } from "../../interfaces";
import { V4_INITIALIZE_TOPIC } from "../../indexer/abis/uniswapV4PoolManager";
import { META_DEX_LAST_BLOCK, resetLiveLagGateForTests } from "../../indexer/dexLivePriority";
import {
  MANAGER,
  addressAt,
  fakeChain,
  fakePools,
  initializeDecoder,
  initializeLog,
  memoryMeta,
  recordingLogger,
  v4Registry,
} from "../../test/v4Fakes";
import {
  MAX_RANGE_ATTEMPTS,
  META_V4_INIT_PREPASS,
  V4InitializePrepass,
  type V4InitPrepassState,
  type V4InitializePrepassOptions,
} from "./V4InitializePrepass";

/**
 * The prepass exists because a v4 swap whose pool's Initialize still sits in
 * an unreplayed gap row is dropped by the live tail and never revisited. These
 * pin that it registers exactly those pools (and nothing else), never touches
 * the rows the replayer still owes, keeps a restart-safe checkpoint that never
 * claims an unscanned block, and stays behind the DEX live-lag gate.
 */

const HEAD = 10_000;
const NOW_S = 1_800_000_000;
const FAST: Omit<V4InitializePrepassOptions, "enabled"> = {
  chunkBlocks: 100,
  chunkPauseMs: 0,
  eventPauseMs: 0,
  gatePollMs: 2,
  startDelayMs: 0,
  recheckMs: 60_000,
  retryMs: 60_000,
};

beforeEach(() => resetLiveLagGateForTests());

function row(fromBlock: number, toBlock: number, status: "pending" | "parked" = "pending", createdTs = NOW_S - 3600) {
  return { fromBlock, toBlock, createdTs, status } satisfies IngestGapRow;
}

function ledger(initial: IngestGapRow[]) {
  const rows = initial.map((r) => ({ ...r }));
  return { rows, repo: { listAll: async () => rows.map((r) => ({ ...r })) } };
}

function trackerSpy() {
  const skipped = new Map<string, string | undefined>();
  const completed = new Map<string, string | undefined>();
  const updates: Array<[string, BackfillUpdate]> = [];
  const tracker: IBackfillTracker = {
    update: (id, u) => void updates.push([id, u]),
    start: () => {},
    complete: (id, d) => void completed.set(id, d),
    skip: (id, d) => void skipped.set(id, d),
    fail: () => {},
    markComplete: () => {},
    snapshot: () => [],
  };
  return { tracker, skipped, completed, updates };
}

function setup(opts: {
  rows: IngestGapRow[];
  initBlocks: number[];
  known?: number[];
  enabled?: boolean;
  meta?: ReturnType<typeof memoryMeta>;
  onCreate?: (address: string) => void;
  now?: () => number;
}) {
  const chain = fakeChain(
    HEAD,
    opts.initBlocks.map((b) => initializeLog(b)),
  );
  const gaps = ledger(opts.rows);
  const meta = opts.meta ?? memoryMeta();
  const pools = fakePools((opts.known ?? []).map((b) => addressAt(b)), opts.onCreate);
  const logger = recordingLogger();
  const spy = trackerSpy();
  const make = () =>
    new V4InitializePrepass(
      chain,
      initializeDecoder,
      pools.indexer,
      gaps.repo,
      meta,
      v4Registry,
      [MANAGER],
      logger,
      { ...FAST, enabled: opts.enabled ?? true, now: opts.now ?? (() => NOW_S * 1000) },
      spy.tracker,
    );
  return { chain, gaps, meta, pools, logger, spy, make };
}

function state(meta: ReturnType<typeof memoryMeta>): V4InitPrepassState {
  return JSON.parse(meta.store.get(META_V4_INIT_PREPASS) ?? "null") as V4InitPrepassState;
}

const ranges = (chain: ReturnType<typeof fakeChain>) => chain.getLogsCalls.map((c) => [c.fromBlock, c.toBlock]);

describe("V4InitializePrepass first pass", () => {
  it("registers pools initialized inside pending AND parked rows, newest first, and nothing in live blocks", async () => {
    const env = setup({
      rows: [row(500, 599, "parked"), row(1_000, 1_099), row(3_000, 3_099)],
      // 2,500 is a live-ingested block (no row): the live path already owns it.
      initBlocks: [550, 1_050, 2_500, 3_050],
    });
    const summary = await env.make().runOnce();

    expect(env.pools.created).toEqual([addressAt(3_050), addressAt(1_050), addressAt(550)]);
    expect(ranges(env.chain)).toEqual([
      [3_000, 3_099],
      [1_000, 1_099],
      [500, 599],
    ]);
    // Initialize-only, manager-only filter.
    for (const call of env.chain.getLogsCalls) {
      expect(call.address).toEqual([MANAGER]);
      expect(call.topics).toEqual([V4_INITIALIZE_TOPIC]);
    }
    expect(summary).toMatchObject({ outcome: "complete", ranges: 3, initializes: 3, registered: 3, holes: 0 });
    expect(state(env.meta)).toMatchObject({ doneThrough: 3_099, pass: null, holes: [] });
    expect(env.spy.completed.get("v4-init-prepass")).toContain("3 new pools");
    expect(env.logger.lines.some((l) => l.msg === "v4 Initialize prepass complete")).toBe(true);
  });

  it("leaves every gap row exactly as it found it — the replayer still owes them", async () => {
    const env = setup({ rows: [row(500, 599, "parked"), row(1_000, 1_099)], initBlocks: [550, 1_050] });
    const before = JSON.stringify(env.gaps.rows);
    await env.make().runOnce();
    expect(JSON.stringify(env.gaps.rows)).toBe(before);
  });

  it("walks a multi-chunk row top-down and skips pools that already have a row", async () => {
    const env = setup({ rows: [row(1_000, 1_349)], initBlocks: [1_010, 1_200, 1_340], known: [1_200] });
    const summary = await env.make().runOnce();
    expect(ranges(env.chain)).toEqual([
      [1_250, 1_349],
      [1_150, 1_249],
      [1_050, 1_149],
      [1_000, 1_049],
    ]);
    expect(env.pools.created).toEqual([addressAt(1_340), addressAt(1_010)]);
    expect(summary).toMatchObject({ initializes: 3, registered: 2 });
    // A known pool costs no block-timestamp RPC.
    expect(env.chain.timestampCalls).toBe(2);
  });
});

describe("V4InitializePrepass idempotency", () => {
  it("a second pass over an unchanged ledger reads no logs and writes nothing", async () => {
    const env = setup({ rows: [row(1_000, 1_099), row(3_000, 3_099)], initBlocks: [1_050, 3_050] });
    const prepass = env.make();
    await prepass.runOnce();
    const calls = env.chain.getLogsCalls.length;
    const writes = env.meta.writes.length;

    const again = await prepass.runOnce();
    expect(again.outcome).toBe("idle");
    expect(env.chain.getLogsCalls.length).toBe(calls);
    expect(env.meta.writes.length).toBe(writes);
    expect(env.pools.created).toHaveLength(2);
  });

  it("re-scanning already registered pools (lost checkpoint) registers nothing twice", async () => {
    const env = setup({ rows: [row(1_000, 1_099), row(3_000, 3_099)], initBlocks: [1_050, 3_050] });
    await env.make().runOnce();
    env.meta.store.delete(META_V4_INIT_PREPASS);

    const rescan = await env.make().runOnce();
    expect(rescan).toMatchObject({ outcome: "complete", initializes: 2, registered: 0 });
    expect(env.pools.created).toHaveLength(2);
  });
});

describe("V4InitializePrepass checkpoint", () => {
  it("resumes after a restart mid-row without re-reading the chunks it finished", async () => {
    const ref: { current?: V4InitializePrepass } = {};
    const env = setup({
      rows: [row(0, 999)],
      initBlocks: [50, 450, 850, 950],
      onCreate: (address) => {
        if (address === addressAt(850)) void ref.current?.stop();
      },
    });
    const prepass = (ref.current = env.make());
    expect((await prepass.runOnce()).outcome).toBe("stopped");
    // Chunks [900,999] and [800,899] finished; nothing below 800 is claimed.
    expect(state(env.meta).pass).toMatchObject({ top: 999, low: 800 });

    const callsBefore = env.chain.getLogsCalls.length;
    const resumed = await env.make().runOnce();
    const after = env.chain.getLogsCalls.slice(callsBefore);
    expect(resumed.outcome).toBe("complete");
    expect(after.every((c) => c.toBlock < 800)).toBe(true);
    expect(after[0]).toMatchObject({ fromBlock: 700, toBlock: 799 });
    expect(env.pools.created).toEqual([addressAt(950), addressAt(850), addressAt(450), addressAt(50)]);
    expect(state(env.meta)).toMatchObject({ doneThrough: 999, pass: null });
  });

  it("a stop between two logs of one chunk checkpoints just above the unprocessed one", async () => {
    const ref: { current?: V4InitializePrepass } = {};
    const env = setup({
      rows: [row(900, 999)],
      initBlocks: [950, 990],
      onCreate: (address) => {
        if (address === addressAt(990)) void ref.current?.stop();
      },
    });
    const prepass = (ref.current = env.make());
    await prepass.runOnce();
    // 990 done, 950 not: the frontier may stand on 951, never lower.
    expect(state(env.meta).pass).toMatchObject({ low: 951 });

    await env.make().runOnce();
    expect(env.pools.created).toEqual([addressAt(990), addressAt(950)]);
  });
});

describe("V4InitializePrepass re-checks", () => {
  it("scans only rows newer than the last pass, plus rows that appeared below it since", async () => {
    const env = setup({ rows: [row(1_000, 1_099), row(3_000, 3_099)], initBlocks: [1_050, 3_050] });
    await env.make().runOnce();
    const callsBefore = env.chain.getLogsCalls.length;

    // A live skip-ahead lands above everything; an operator insert lands
    // inside covered territory with a fresh created_ts.
    env.gaps.rows.push(row(5_000, 5_099, "pending", NOW_S + 5));
    env.gaps.rows.push(row(2_000, 2_099, "pending", NOW_S + 5));
    env.chain.logs.push(initializeLog(5_050), initializeLog(2_050));

    const next = await env.make().runOnce();
    expect(ranges(env.chain).slice(callsBefore)).toEqual([
      [5_000, 5_099],
      [2_000, 2_099],
    ]);
    expect(next).toMatchObject({ outcome: "complete", registered: 2 });
    expect(state(env.meta).doneThrough).toBe(5_099);
  });

  it("never scans above the chain head; the remainder waits for a later pass", async () => {
    const env = setup({ rows: [row(9_900, 10_199)], initBlocks: [9_950, 10_150] });
    await env.make().runOnce();
    expect(Math.max(...env.chain.getLogsCalls.map((c) => c.toBlock))).toBe(HEAD);
    expect(env.pools.created).toEqual([addressAt(9_950)]);

    env.chain.head = 10_500;
    await env.make().runOnce();
    expect(env.pools.created).toEqual([addressAt(9_950), addressAt(10_150)]);
  });

  it("sweeps rows created DURING a long pass before continuing with older ones", async () => {
    let nowMs = NOW_S * 1000;
    const env = setup({
      rows: [row(1_000, 1_099), row(3_000, 3_099)],
      initBlocks: [1_050, 3_050],
      now: () => nowMs,
      onCreate: (address) => {
        if (address !== addressAt(3_050)) return;
        // The live tail skips ahead while the pass is busy with 3,000.
        env.gaps.rows.push(row(6_000, 6_099, "pending", NOW_S + 60));
        env.chain.logs.push(initializeLog(6_050));
        nowMs += 3 * 60_000;
      },
    });
    await env.make().runOnce();
    expect(ranges(env.chain)).toEqual([
      [3_000, 3_099],
      [6_000, 6_099],
      [1_000, 1_099],
    ]);
    expect(state(env.meta).doneThrough).toBe(6_099);
  });

  it("checks for newer rows between the chunks of one long row as well", async () => {
    let nowMs = NOW_S * 1000;
    const env = setup({
      rows: [row(1_000, 1_299)],
      initBlocks: [1_050, 1_250],
      now: () => nowMs,
      onCreate: (address) => {
        if (address !== addressAt(1_250)) return;
        env.gaps.rows.push(row(6_000, 6_099, "pending", NOW_S + 60));
        env.chain.logs.push(initializeLog(6_050));
        nowMs += 3 * 60_000;
      },
    });
    await env.make().runOnce();
    expect(ranges(env.chain)).toEqual([
      [1_200, 1_299],
      [6_000, 6_099],
      [1_100, 1_199],
      [1_000, 1_099],
    ]);
    expect(env.pools.created).toEqual([addressAt(1_250), addressAt(6_050), addressAt(1_050)]);
  });
});

describe("V4InitializePrepass failures", () => {
  it("retries a failing range, then sets it aside as a hole and sweeps on; the hole heals later", async () => {
    const env = setup({ rows: [row(1_000, 1_099), row(3_000, 3_099)], initBlocks: [1_050, 3_050] });
    env.chain.failingBlocks = new Set([3_050]);
    const prepass = env.make();
    for (let i = 1; i < MAX_RANGE_ATTEMPTS; i++) {
      expect((await prepass.runOnce()).outcome).toBe("retry");
      expect(env.pools.created).toEqual([]);
    }
    const last = await prepass.runOnce();
    expect(last).toMatchObject({ outcome: "complete", holes: 1 });
    expect(env.pools.created).toEqual([addressAt(1_050)]);
    expect(state(env.meta).holes).toEqual([[3_000, 3_099]]);

    env.chain.failingBlocks.clear();
    const healed = await prepass.runOnce();
    expect(healed).toMatchObject({ outcome: "complete", holes: 0 });
    expect(env.pools.created).toEqual([addressAt(1_050), addressAt(3_050)]);
  });
});

describe("V4InitializePrepass gating and switches", () => {
  it("yields to the DEX live-lag gate before reading anything", async () => {
    const meta = memoryMeta({ [META_DEX_LAST_BLOCK]: String(HEAD - 2_000) });
    const env = setup({ rows: [row(1_000, 1_099)], initBlocks: [1_050], meta });
    const run = env.make().runOnce();
    await new Promise((r) => setTimeout(r, 30));
    expect(env.chain.getLogsCalls).toHaveLength(0);

    meta.store.set(META_DEX_LAST_BLOCK, String(HEAD - 10));
    expect((await run).outcome).toBe("complete");
    expect(env.pools.created).toEqual([addressAt(1_050)]);
    expect(env.logger.lines.some((l) => l.msg === "v4 Initialize prepass paused — yielding RPC to live tail")).toBe(
      true,
    );
  });

  it("is inert when disabled: no ledger read, no RPC, no write", async () => {
    const env = setup({ rows: [row(1_000, 1_099)], initBlocks: [1_050], enabled: false });
    let listed = 0;
    const inner = env.gaps.repo.listAll;
    env.gaps.repo.listAll = async () => {
      listed += 1;
      return inner();
    };
    const prepass = env.make();
    await prepass.start();
    await new Promise((r) => setTimeout(r, 20));
    expect((await prepass.runOnce()).outcome).toBe("idle");
    await prepass.stop();

    expect(listed).toBe(0);
    expect(env.chain.getLogsCalls).toHaveLength(0);
    expect(env.meta.writes).toHaveLength(0);
    expect(env.spy.skipped.get("v4-init-prepass")).toMatch(/V4_INIT_PREPASS_ENABLED/);
  });

  it("start() runs a pass on its own schedule when enabled", async () => {
    const env = setup({ rows: [row(1_000, 1_099)], initBlocks: [1_050] });
    const prepass = env.make();
    await prepass.start();
    await new Promise((r) => setTimeout(r, 50));
    await prepass.stop();
    expect(env.pools.created).toEqual([addressAt(1_050)]);
  });
});
