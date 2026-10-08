import { describe, expect, it } from "vitest";

import {
  EXPLORER_LAG_PROBE_TTL_MS,
  EXPLORER_LAG_RESUME_BLOCKS,
  EXPLORER_LAG_YIELD_BLOCKS,
  EXPLORER_WATERMARK_FROZEN_MS,
  ExplorerLagGate,
} from "./explorerLagGate";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

function harness(opts: { head?: number; watermark?: number | undefined }) {
  let head = opts.head ?? 10_000;
  let watermark = opts.watermark;
  let clock = 0;
  let metaReads = 0;
  let headReads = 0;
  const gate = new ExplorerLagGate(
    { getBlockNumber: async () => { headReads++; return head; } } as never,
    { getNumber: async () => { metaReads++; return watermark; } },
    () => clock,
  );
  return {
    gate,
    get metaReads() { return metaReads; },
    get headReads() { return headReads; },
    setWatermark: (n: number | undefined) => { watermark = n; },
    setHead: (n: number) => { head = n; },
    tick: (ms: number) => { clock += ms; },
    wait: (running: () => boolean = () => true) =>
      gate.waitWhileBehind(running, logger, 1, "Gap replay"),
  };
}

describe("ExplorerLagGate", () => {
  it("does not gate when no explorer watermark exists", async () => {
    const h = harness({ watermark: undefined });
    expect(await h.wait()).toBe(true);
  });

  it("pauses above the yield line and resumes only at the resume line (sticky)", async () => {
    const h = harness({ head: 10_000, watermark: 10_000 - (EXPLORER_LAG_YIELD_BLOCKS + 1) });
    let polls = 0;
    const proceeded = await h.gate.waitWhileBehind(
      () => {
        polls++;
        if (polls === 2) {
          // Just above the resume line: hysteresis must keep holding.
          h.setWatermark(10_000 - (EXPLORER_LAG_RESUME_BLOCKS + 1));
          h.tick(EXPLORER_LAG_PROBE_TTL_MS);
        }
        if (polls === 4) {
          // The resume line itself releases the gate.
          h.setWatermark(10_000 - EXPLORER_LAG_RESUME_BLOCKS);
          h.tick(EXPLORER_LAG_PROBE_TTL_MS);
        }
        return polls < 10;
      },
      logger, 1, "Gap replay",
    );
    expect(proceeded).toBe(true);
    // Three probes: above the yield line pauses, one above the resume line
    // still holds, the resume line releases. (The gate asks isRunning twice a
    // probe, before it and after it, so polls is not the probe count.)
    expect(h.metaReads).toBe(3);
  });

  it("caches the probe so per-chunk consultation is nearly free", async () => {
    const h = harness({ head: 10_000, watermark: 10_000 });
    await h.wait();
    await h.wait();
    await h.wait();
    expect(h.metaReads).toBe(1);
    expect(h.headReads).toBe(1);
    h.tick(EXPLORER_LAG_PROBE_TTL_MS);
    await h.wait();
    expect(h.metaReads).toBe(2);
  });

  it("stands down when the watermark freezes — never gates on a dead explorer", async () => {
    const h = harness({ head: 10_000, watermark: 2_000 });
    let polls = 0;
    // Gated at first: behind, and the watermark was only just observed.
    expect(await h.wait(() => ++polls <= 3)).toBe(false);
    // Same watermark 10+ minutes later: the explorer is down, not behind.
    h.tick(EXPLORER_WATERMARK_FROZEN_MS + EXPLORER_LAG_PROBE_TTL_MS);
    expect(await h.wait()).toBe(true);
  });

  it("a stop that lands during the probe ends the wait, even when the explorer is caught up", async () => {
    // A stop() landing in the probe used to meet a passing lag and return
    // true, so gap replay started one more chunk during the shutdown drain.
    let running = true;
    const caughtUp = new ExplorerLagGate(
      { getBlockNumber: async () => { running = false; return 10_000; } } as never,
      { getNumber: async () => 10_000 },
      () => 0,
    );
    expect(await caughtUp.waitWhileBehind(() => running, logger, 1, "Gap replay")).toBe(false);

    // Same when no explorer has ever written a watermark (the gate passes everything then).
    running = true;
    const noExplorer = new ExplorerLagGate(
      { getBlockNumber: async () => 10_000 } as never,
      { getNumber: async () => { running = false; return undefined; } },
      () => 0,
    );
    expect(await noExplorer.waitWhileBehind(() => running, logger, 1, "Gap replay")).toBe(false);
  });

  it("fails open when the probe errors with no cached picture", async () => {
    const gate = new ExplorerLagGate(
      { getBlockNumber: async () => 10_000 } as never,
      { getNumber: async () => { throw new Error("pg down"); } },
      () => 0,
    );
    expect(await gate.waitWhileBehind(() => true, logger, 1, "Gap replay")).toBe(true);
  });

  it("holds the last picture across a probe blip instead of flapping open", async () => {
    let fail = false;
    let clock = 0;
    const gate = new ExplorerLagGate(
      { getBlockNumber: async () => 10_000 } as never,
      { getNumber: async () => {
          if (fail) throw new Error("pg blip");
          return 10_000 - (EXPLORER_LAG_YIELD_BLOCKS + 1);
        } },
      () => clock,
    );
    let polls = 0;
    const done = await gate.waitWhileBehind(() => {
      polls++;
      if (polls === 2) { fail = true; clock += EXPLORER_LAG_PROBE_TTL_MS; }
      // Still running after the blip's probe: an open gate would return true there.
      return polls < 6;
    }, logger, 1, "Gap replay");
    expect(done).toBe(false); // still gated — the blip did not open the gate
  });
});

describe("ExplorerLagGate.status()", () => {
  it("reports an empty picture before the first probe", () => {
    const h = harness({ watermark: 1_000 });
    expect(h.gate.status()).toEqual({ suppressed: false, lag: null, cachedAt: null, frozen: false });
  });

  it("reports the sticky hold, the measured lag and the probe time while gated", async () => {
    const h = harness({ head: 10_000, watermark: 10_000 - (EXPLORER_LAG_YIELD_BLOCKS + 1) });
    h.tick(1_234);
    let polls = 0;
    expect(await h.wait(() => ++polls <= 2)).toBe(false);
    expect(h.gate.status()).toEqual({
      suppressed: true,
      lag: EXPLORER_LAG_YIELD_BLOCKS + 1,
      cachedAt: 1_234,
      frozen: false,
    });
  });

  it("drops the hold at the resume line", async () => {
    const h = harness({ head: 10_000, watermark: 10_000 - (EXPLORER_LAG_YIELD_BLOCKS + 1) });
    let polls = 0;
    await h.wait(() => ++polls <= 2);
    h.setWatermark(10_000 - EXPLORER_LAG_RESUME_BLOCKS);
    h.tick(EXPLORER_LAG_PROBE_TTL_MS);
    expect(await h.wait()).toBe(true);
    expect(h.gate.status()).toMatchObject({ suppressed: false, lag: EXPLORER_LAG_RESUME_BLOCKS, frozen: false });
  });

  it("reports frozen while the fail-open valve has the gate stood down, and clears it on movement", async () => {
    // The 2026-09-30 22:57Z shape: explorer watermark parked above the node's
    // head, the gate stood down, every deferrable DEX writer ungated.
    const h = harness({ head: 10_000, watermark: 2_000 });
    let polls = 0;
    await h.wait(() => ++polls <= 2);
    h.tick(EXPLORER_WATERMARK_FROZEN_MS + EXPLORER_LAG_PROBE_TTL_MS);
    expect(await h.wait()).toBe(true);
    expect(h.gate.status()).toMatchObject({ frozen: true, lag: null });

    h.setWatermark(9_900);
    h.tick(EXPLORER_LAG_PROBE_TTL_MS);
    await h.wait();
    expect(h.gate.status()).toMatchObject({ frozen: false, lag: 100, suppressed: false });
  });

  it("never probes: reading status costs no meta or head read", async () => {
    const h = harness({ head: 10_000, watermark: 10_000 });
    await h.wait();
    const reads = [h.metaReads, h.headReads];
    h.gate.status();
    h.gate.status();
    expect([h.metaReads, h.headReads]).toEqual(reads);
  });
});
