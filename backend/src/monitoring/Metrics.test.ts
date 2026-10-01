import { describe, expect, it } from "vitest";

import { FALLBACK_OP_PREFIX, Metrics } from "./Metrics";

/**
 * Accounting rules for the revert channel (alert-calibration fix): pair
 * discovery deliberately probes slot0/getReserves on contracts that may not be
 * pools, so a deterministic revert is business as usual — it must count toward
 * total calls (usage projection stays honest) without ever driving the
 * transport error rate that holds the "RPC calls failing" warn amber.
 */
describe("Metrics RPC revert accounting", () => {
  it("keeps reverts out of the error counters but inside the call totals", () => {
    const m = new Metrics();
    m.recordRpc("getLogs", true, 10);
    m.recordRpcRevert("call", 5);
    m.recordRpcRevert("call", 7);

    const snap = m.rpcSnapshot();
    expect(snap.totalCalls).toBe(3);
    expect(snap.totalErrors).toBe(0);
    expect(snap.errorsPerMin).toBe(0);
    expect(snap.totalReverts).toBe(2);
    expect(snap.revertsPerMin).toBeGreaterThan(0);
    expect(snap.callsPerMin).toBeGreaterThan(0);
  });

  it("keeps transport failures in the error counters (control)", () => {
    const m = new Metrics();
    m.recordRpc("call", false, 30_500);

    const snap = m.rpcSnapshot();
    expect(snap.totalCalls).toBe(1);
    expect(snap.totalErrors).toBe(1);
    expect(snap.errorsPerMin).toBeGreaterThan(0);
    expect(snap.totalReverts).toBe(0);
    expect(snap.revertsPerMin).toBe(0);
  });

  it("attributes a revert to its op as a non-error call", () => {
    const m = new Metrics();
    m.recordRpcRevert("call", 12);

    const op = m.rpcSnapshot().byOp.find((o) => o.label === "call");
    expect(op).toBeDefined();
    expect(op!.count).toBe(1);
    expect(op!.errors).toBe(0);
    expect(op!.avgMs).toBe(12);
  });
});

/**
 * Live vs replay vs history (2026-09-30): with the live tail asleep behind the
 * node, GapReplayer's 250-block chunks kept the single blocks/min meter at
 * 250-500, so "DEX ingestion stopped" could never fire and the throughput
 * chart showed replay as if it were the tail.
 */
describe("Metrics block-rate source split", () => {
  it("keeps blocksPerMin the sum of every source", () => {
    const m = new Metrics();
    m.recordBlocksProcessed(100, "live");
    m.recordBlocksProcessed(250, "replay");
    m.recordBlocksProcessed(40, "history");

    const s = m.ingestionSnapshot();
    expect(s.blocksPerMin).toBeCloseTo(390, 6);
    expect(s.liveBlocksPerMin).toBeCloseTo(100, 6);
    expect(s.replayBlocksPerMin).toBeCloseTo(250, 6);
    expect(s.historyBlocksPerMin).toBeCloseTo(40, 6);
    expect(s.liveBlocksPerMin + s.replayBlocksPerMin + s.historyBlocksPerMin).toBeCloseTo(
      s.blocksPerMin,
      6,
    );
  });

  it("replay does not move the live rate or the live commit stamp", () => {
    const m = new Metrics();
    m.recordBlocksProcessed(250, "replay");
    m.recordBlocksProcessed(250, "replay");

    const s = m.ingestionSnapshot();
    expect(s.blocksPerMin).toBeCloseTo(500, 6);
    expect(s.replayBlocksPerMin).toBeCloseTo(500, 6);
    expect(s.liveBlocksPerMin).toBe(0);
    expect(s.lastLiveCommitAt).toBeNull();
  });

  it("history does not move the live rate either", () => {
    const m = new Metrics();
    m.recordBlocksProcessed(250, "history");
    const s = m.ingestionSnapshot();
    expect(s.liveBlocksPerMin).toBe(0);
    expect(s.historyBlocksPerMin).toBeCloseTo(250, 6);
    expect(s.lastLiveCommitAt).toBeNull();
  });

  it("stamps lastLiveCommitAt on a live commit", () => {
    const m = new Metrics();
    const before = Date.now();
    m.recordBlocksProcessed(3, "live");
    const at = m.ingestionSnapshot().lastLiveCommitAt;
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThanOrEqual(before);
    expect(at!).toBeLessThanOrEqual(Date.now());
  });

  it("ignores empty and invalid counts on every meter", () => {
    const m = new Metrics();
    m.recordBlocksProcessed(0, "live");
    m.recordBlocksProcessed(-5, "replay");
    m.recordBlocksProcessed(Number.NaN, "history");
    const s = m.ingestionSnapshot();
    expect(s.blocksPerMin).toBe(0);
    expect(s.liveBlocksPerMin).toBe(0);
    expect(s.replayBlocksPerMin).toBe(0);
    expect(s.historyBlocksPerMin).toBe(0);
    expect(s.lastLiveCommitAt).toBeNull();
  });
});

describe("Metrics fallback-endpoint rates", () => {
  it("counts only fallback-prefixed ops, failures separately", () => {
    const m = new Metrics();
    m.recordRpc(`${FALLBACK_OP_PREFIX}getLogs`, false, 10);
    m.recordRpc(`${FALLBACK_OP_PREFIX}getLogs`, false, 10);
    m.recordRpc(`${FALLBACK_OP_PREFIX}getBlockNumber`, true, 10);
    m.recordRpc("getLogs", false, 10); // the primary failing is not the fallback failing
    const s = m.rpcSnapshot();
    expect(s.fallbackCallsPerMin).toBe(3);
    expect(s.fallbackErrorsPerMin).toBe(2);
    expect(s.errorsPerMin).toBe(3); // the total error rate is unchanged
  });
});
