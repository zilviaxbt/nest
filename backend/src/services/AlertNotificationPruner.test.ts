import { describe, expect, it, vi } from "vitest";

import type { IAlertNotificationRepository } from "../database/repositories/PgAlertsRepositories";
import { NoopLogger } from "../test/kit";
import {
  AlertNotificationPruner,
  LINK_CODE_KEEP_PAST_EXPIRY_SEC,
  OUTBOX_FINISHED_RETENTION_SEC,
} from "./AlertNotificationPruner";

/**
 * Retention must drain every shape — age cap, dedup age cap, per-owner cap, and
 * the spent-one-shot rules those deletes strand — in bounded chunks
 * (CandlePruner/SwapPruner pattern), and each knob at 0 must disable exactly its
 * own shape.
 */

/** Access the private prune/running without starting the real timers. */
function runnable(pruner: AlertNotificationPruner) {
  return pruner as unknown as { running: boolean; prune(): Promise<void> };
}

function fakeNotifications(results: {
  age: number[];
  dedup: number[];
  cap: number[];
  spent?: number[];
}) {
  const spentResults = results.spent ?? [];
  const calls = {
    age: 0,
    dedup: 0,
    cap: 0,
    spent: 0,
    order: [] as string[],
    cutoffs: [] as number[],
    caps: [] as number[],
  };
  const repo = {
    pruneByAgeChunk: async (cutoffTs: number, _chunk: number) => {
      calls.age += 1;
      calls.order.push("age");
      calls.cutoffs.push(cutoffTs);
      return results.age.shift() ?? 0;
    },
    pruneDedupByAgeChunk: async (cutoffTs: number, _chunk: number) => {
      calls.dedup += 1;
      calls.order.push("dedup");
      calls.cutoffs.push(cutoffTs);
      return results.dedup.shift() ?? 0;
    },
    pruneByOwnerCapChunk: async (cap: number, _chunk: number) => {
      calls.cap += 1;
      calls.order.push("cap");
      calls.caps.push(cap);
      return results.cap.shift() ?? 0;
    },
    pruneSpentOneShotRulesChunk: async (_chunk: number) => {
      calls.spent += 1;
      calls.order.push("spent");
      return spentResults.shift() ?? 0;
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
        spent: [2],
      });
      const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger());
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      expect(calls.age).toBe(3);
      expect(calls.dedup).toBe(2);
      expect(calls.cap).toBe(1);
      expect(calls.spent).toBe(1);
      // The rule sweep runs LAST: a notification deleted by either cap in this
      // same pass strands its one-shot rule, and the sweep must see that.
      expect(calls.order.at(-1)).toBe("spent");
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
    // The stranded-rule sweep is nobody's knob: it repairs whatever the enabled
    // shapes just deleted, so it runs on every pass.
    expect(a.calls.spent).toBe(1);

    const b = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
    const noCap = new AlertNotificationPruner(b.repo, 30, 0, new NoopLogger());
    runnable(noCap).running = true;
    await runnable(noCap).prune();
    expect(b.calls.age).toBe(1);
    expect(b.calls.dedup).toBe(1);
    expect(b.calls.cap).toBe(0);
    expect(b.calls.spent).toBe(1);
  });

  it("drains the spent-rule sweep in chunks until a short chunk, like every shape", async () => {
    const { repo, calls } = fakeNotifications({
      age: [0],
      dedup: [0],
      cap: [0],
      // chunkSize is 5_000: one full chunk, then a short one.
      spent: [5_000, 9],
    });
    const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger());
    runnable(pruner).running = true;
    await runnable(pruner).prune();

    expect(calls.spent).toBe(2);
  });

  it("does nothing when both retention knobs are 0", async () => {
    const { repo, calls } = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
    const pruner = new AlertNotificationPruner(repo, 0, 0, new NoopLogger());
    await pruner.start(); // disabled — never flips `running`
    await runnable(pruner).prune();

    // Including the rule sweep: a pruner that never runs never deletes a rule.
    expect(calls.age + calls.dedup + calls.cap + calls.spent).toBe(0);
  });

  it("drains expired link codes and settled outbox rows on their own horizons, after the inbox shapes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(3_000_000 * 1000);
    try {
      const { repo, calls } = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
      const codeCalls: number[] = [];
      const outboxCalls: number[] = [];
      const codeResults = [5_000, 1];
      const delivery = {
        linkCodes: {
          pruneExpiredChunk: async (cutoffTs: number, _chunk: number) => {
            calls.order.push("codes");
            codeCalls.push(cutoffTs);
            return codeResults.shift() ?? 0;
          },
        },
        outbox: {
          pruneFinishedChunk: async (cutoffTs: number, _chunk: number) => {
            calls.order.push("outbox");
            outboxCalls.push(cutoffTs);
            return 0;
          },
        },
      };
      const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger(), delivery);
      runnable(pruner).running = true;
      await runnable(pruner).prune();

      // Chunked like every shape: one full chunk, then a short one.
      expect(codeCalls).toEqual([
        3_000_000 - LINK_CODE_KEEP_PAST_EXPIRY_SEC,
        3_000_000 - LINK_CODE_KEEP_PAST_EXPIRY_SEC,
      ]);
      expect(outboxCalls).toEqual([3_000_000 - OUTBOX_FINISHED_RETENTION_SEC]);
      expect(calls.order.slice(-3)).toEqual(["codes", "codes", "outbox"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settled outbox rows are kept a week; link codes a day past expiry or consumption", () => {
    expect(OUTBOX_FINISHED_RETENTION_SEC).toBe(7 * 86_400);
    expect(LINK_CODE_KEEP_PAST_EXPIRY_SEC).toBe(86_400);
  });

  describe("the DEX live-lag gate on the delivery drains", () => {
    function deliveryTargets(liveTailBehind: () => Promise<boolean>) {
      const drained: string[] = [];
      return {
        drained,
        delivery: {
          linkCodes: {
            pruneExpiredChunk: async () => {
              drained.push("codes");
              return 0;
            },
          },
          outbox: {
            pruneFinishedChunk: async () => {
              drained.push("outbox");
              return 0;
            },
          },
          liveTailBehind,
        },
      };
    }

    it("a behind tail skips the delivery drains for this pass and leaves the inbox shapes alone", async () => {
      const { repo, calls } = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
      const gate = vi.fn(async () => true);
      const { drained, delivery } = deliveryTargets(gate);
      const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger(), delivery);
      runnable(pruner).running = true;
      await runnable(pruner).prune();
      expect(gate).toHaveBeenCalledTimes(1);
      expect(drained).toEqual([]);
      expect(calls.order).toEqual(["age", "dedup", "cap", "spent"]);

      // The next pass, tail caught up: both drains run.
      gate.mockResolvedValueOnce(false);
      await runnable(pruner).prune();
      expect(drained).toEqual(["codes", "outbox"]);
    });

    it("a probe that throws counts as behind", async () => {
      const { repo } = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
      const { drained, delivery } = deliveryTargets(async () => {
        throw new Error("rpc down");
      });
      const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger(), delivery);
      runnable(pruner).running = true;
      await runnable(pruner).prune();
      expect(drained).toEqual([]);
    });
  });

  it("without delivery targets it drains only the inbox shapes (pre-outbox wiring)", async () => {
    const { repo, calls } = fakeNotifications({ age: [0], dedup: [0], cap: [0] });
    const pruner = new AlertNotificationPruner(repo, 30, 500, new NoopLogger());
    runnable(pruner).running = true;
    await runnable(pruner).prune();
    expect(calls.order).toEqual(["age", "dedup", "cap", "spent"]);
  });
});
