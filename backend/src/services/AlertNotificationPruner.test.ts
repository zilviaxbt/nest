import { describe, expect, it, vi } from "vitest";

import type { IAlertNotificationRepository } from "../database/repositories/PgAlertsRepositories";
import { NoopLogger } from "../test/kit";
import { AlertNotificationPruner } from "./AlertNotificationPruner";

/**
 * Retention must drain every shape — age cap, dedup age cap, per-owner cap —
 * in bounded chunks (CandlePruner/SwapPruner pattern), and each knob at 0 must
 * disable exactly its own shape.
 */

/** Access the private prune/running without starting the real timers. */
function runnable(pruner: AlertNotificationPruner) {
  return pruner as unknown as { running: boolean; prune(): Promise<void> };
}

function fakeNotifications(results: { age: number[]; dedup: number[]; cap: number[] }) {
  const calls = { age: 0, dedup: 0, cap: 0, cutoffs: [] as number[], caps: [] as number[] };
  const repo = {
    pruneByAgeChunk: async (cutoffTs: number, _chunk: number) => {
      calls.age += 1;
      calls.cutoffs.push(cutoffTs);
      return results.age.shift() ?? 0;
    },
    pruneDedupByAgeChunk: async (cutoffTs: number, _chunk: number) => {
      calls.dedup += 1;
      calls.cutoffs.push(cutoffTs);
      return results.dedup.shift() ?? 0;
    },
    pruneByOwnerCapChunk: async (cap: number, _chunk: number) => {
      calls.cap += 1;
      calls.caps.push(cap);
      return results.cap.shift() ?? 0;
    },
  } as unknown as IAlertNotificationRepository;
  return { repo, calls };
}

describe("AlertNotificationPruner", () => {
  it("drains age, dedup and owner-cap shapes in chunks until each returns a short chunk", async () => {
    // Fake ONLY Date: the drain loop yields via setImmediate between full
    // chunks, which faked timers would park forever.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      // chunkSize is 5_000: two full chunks then a short one for the age shape.
      const { repo, calls } = fakeNotifications({
        age: [5_000, 5_000, 3],
        dedup: [5_000, 0],
        cap: [4],
      });
      const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      expect(calls.age).toBe(3);
      expect(calls.dedup).toBe(2);
      expect(calls.cap).toBe(1);
      // Both age shapes share ONE cutoff: now − retentionDays.
      const expectedCutoff = 3_000_000 - 30 * 86_400;
      expect(calls.cutoffs.every((c) => c === expectedCutoff)).toBe(true);
      expect(calls.caps).toEqual([500]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retentionDays=0 skips both age shapes; retentionPerOwner=0 skips the cap shape", async () => {
    const a = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
    const noAge = new AlertNotificationPruner(a.repo, 0, 500, new NoopLogger());
    runnable(noAge).running = true;
    await runnable(noAge).prune();
    expect(a.calls.age).toBe(0);
    expect(a.calls.dedup).toBe(0);
    expect(a.calls.cap).toBe(1);

    const b = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
    const noCap = new AlertNotificationPruner(b.repo, 30, 0, new NoopLogger());
    runnable(noCap).running = true;
    await runnable(noCap).prune();
    expect(b.calls.age).toBe(1);
    expect(b.calls.dedup).toBe(1);
    expect(b.calls.cap).toBe(0);
  });

  it("does nothing when both retention knobs are 0", async () => {
    const { repo, calls } = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
    const pruner = new AlertNotificationPruner(repo, 0, 0, new NoopLogger());
    await pruner.start(); // disabled — never flips `running`
    await runnable(pruner).prune();

    expect(calls.age + calls.dedup + calls.cap).toBe(0);
  });
});
