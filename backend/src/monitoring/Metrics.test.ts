import { describe, expect, it } from "vitest";

import { Metrics } from "./Metrics";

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
