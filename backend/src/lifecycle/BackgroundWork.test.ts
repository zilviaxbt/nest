import { describe, expect, it } from "vitest";

import { RecordingLogger } from "../test/kit";
import { BackgroundWork } from "./BackgroundWork";

/** A promise the test resolves by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Let pending promise callbacks run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("BackgroundWork", () => {
  it("settle() resolves only after the tracked work has finished", async () => {
    const work = new BackgroundWork();
    const g = gate();
    let finished = false;
    void work.track(
      (async () => {
        await g.promise;
        finished = true;
      })(),
    );

    let settled = false;
    const stopping = work.settle().then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);

    g.open();
    await stopping;
    expect(finished).toBe(true);
    expect(settled).toBe(true);
  });

  it("settle() wakes a sleep at once, and a sleep begun while stopping never waits", async () => {
    const work = new BackgroundWork();
    const started = Date.now();
    let woke = false;
    void work.track(
      (async () => {
        await work.sleep(60_000);
        woke = true;
        await work.sleep(60_000);
      })(),
    );
    await work.settle();
    expect(woke).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("run() starts nothing once stopping; reset() re-arms it", async () => {
    const work = new BackgroundWork();
    let runs = 0;
    work.run(async () => {
      runs += 1;
    });
    await work.settle();
    work.run(async () => {
      runs += 1;
    });
    expect(runs).toBe(1);

    work.reset();
    expect(work.stopping).toBe(false);
    work.run(async () => {
      runs += 1;
    });
    await work.settle();
    expect(runs).toBe(2);
  });

  it("settle() also waits for work tracked while it is waiting", async () => {
    const work = new BackgroundWork();
    const first = gate();
    const second = gate();
    const done: string[] = [];
    void work.track(
      (async () => {
        await first.promise;
        // A hook fired by the first piece of work, tracked before it ends.
        void work.track(
          (async () => {
            await second.promise;
            done.push("hook");
          })(),
        );
        done.push("first");
      })(),
    );
    const stopping = work.settle();
    first.open();
    await flush();
    expect(done).toEqual(["first"]);
    second.open();
    await stopping;
    expect(done).toEqual(["first", "hook"]);
  });

  it("forget() stops settle() waiting for work that may never end", async () => {
    const work = new BackgroundWork();
    const parked = work.track(new Promise<void>(() => {}));
    work.forget(parked);
    await work.settle();
    expect(work.stopping).toBe(true);
  });

  it("a rejection still reaches whoever handles the tracked promise", async () => {
    const work = new BackgroundWork();
    const tracked = work.track(Promise.reject(new Error("boom")));
    await expect(tracked).rejects.toThrow("boom");
    await work.settle();
  });

  it("logFailure() logs at the given level normally and at info once stopping", async () => {
    const work = new BackgroundWork();
    const logger = new RecordingLogger();
    work.logFailure(logger, "error", "pass failed", { error: "x" });
    await work.settle();
    work.logFailure(logger, "error", "pass failed", { error: "Cannot use a pool after calling end on the pool" });
    expect(logger.lines.map((l) => [l.level, l.message, l.meta?.stopping])).toEqual([
      ["error", "pass failed", undefined],
      ["info", "pass failed", true],
    ]);
  });
});
