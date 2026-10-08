import { describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILifecycle, ILogger, LogMeta } from "../interfaces";
import { NoopLogger } from "../test/kit";
import { COPYBACK_GATE_POLL_MS, CopybackConsumerGate, META_EXPLORER_COPYBACK_PREFIX, copybackTablesMidSuffix } from "./CopybackConsumerGate";

/**
 * Review book-9 (amendment A3): an explorer that starts while a copy-back has
 * swapped a table back but not copied its suffix must not start its forward
 * consumers, or they pass the blocks whose rows are still only in
 * `<table>_tail`. The gate holds them while any copy-back record says
 * "swapped" and starts them once none does; with no record it does nothing.
 */

function memoryMeta(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  let failReads = false;
  const meta: IExplorerMeta & { store: Map<string, string>; failReads(v: boolean): void } = {
    store,
    failReads: (v) => {
      failReads = v;
    },
    async get(key) {
      if (failReads) throw new Error("connection refused");
      return store.get(key);
    },
    async set(key, value) {
      store.set(key, value);
    },
    async getNumber(key) {
      const v = store.get(key);
      return v === undefined ? undefined : Number(v);
    },
    async setNumber(key, value) {
      store.set(key, String(value));
    },
  };
  return meta;
}

class Consumer implements ILifecycle {
  public starts = 0;
  public stops = 0;
  constructor(public readonly name: string) {}
  async start() {
    this.starts += 1;
  }
  async stop() {
    this.stops += 1;
  }
}

class CapturingLogger implements ILogger {
  public readonly level = "debug" as const;
  public readonly lines: Array<{ level: string; message: string; meta?: LogMeta }> = [];
  debug(message: string, meta?: LogMeta) {
    this.lines.push({ level: "debug", message, meta });
  }
  info(message: string, meta?: LogMeta) {
    this.lines.push({ level: "info", message, meta });
  }
  warn(message: string, meta?: LogMeta) {
    this.lines.push({ level: "warn", message, meta });
  }
  error(message: string, meta?: LogMeta) {
    this.lines.push({ level: "error", message, meta });
  }
  child() {
    return this;
  }
}

const record = (phase: string) => JSON.stringify({ c: 84_000_000, s: 84_400_000, phase, suffixNext: null, restNext: null, startedAt: 1 });
const until = async (cond: () => boolean, ms = 2_000) => {
  const by = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > by) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("copybackTablesMidSuffix", () => {
  it("lists exactly the tables whose copy-back record says swapped, or does not parse", async () => {
    const meta = memoryMeta({
      [`${META_EXPLORER_COPYBACK_PREFIX}transactions`]: record("swapped"),
      [`${META_EXPLORER_COPYBACK_PREFIX}native_transfers`]: record("suffix"),
      [`${META_EXPLORER_COPYBACK_PREFIX}logs`]: record("copied"),
      [`${META_EXPLORER_COPYBACK_PREFIX}token_transfers`]: "{not json",
    });
    expect((await copybackTablesMidSuffix(meta)).sort()).toEqual(["token_transfers", "transactions"]);
    expect(await copybackTablesMidSuffix(memoryMeta())).toEqual([]);
  });
});

describe("CopybackConsumerGate", () => {
  it("holds nothing on a store with no copy-back record", async () => {
    const consumers = [new Consumer("rel"), new Consumer("nft")];
    const gate = new CopybackConsumerGate({ meta: memoryMeta(), logger: new NoopLogger(), consumers });
    await gate.prepare();
    for (const c of consumers) expect(gate.holds(c)).toBe(false);
    gate.stop();
    expect(consumers.map((c) => c.starts)).toEqual([0, 0]);
  });

  it("holds the consumers, and only them, while a record says swapped, then starts each once when the suffix is copied", async () => {
    const meta = memoryMeta({ [`${META_EXPLORER_COPYBACK_PREFIX}logs`]: record("swapped") });
    const logger = new CapturingLogger();
    const rel = new Consumer("rel");
    const alerts = new Consumer("alerts");
    const other = new Consumer("live tail");
    const gate = new CopybackConsumerGate({ meta, logger, consumers: [rel, alerts], pollMs: 10 });
    await gate.prepare();
    expect(gate.holds(rel)).toBe(true);
    expect(gate.holds(alerts)).toBe(true);
    expect(gate.holds(other)).toBe(false);
    expect(logger.lines.find((l) => l.level === "error")?.meta).toMatchObject({ tables: ["logs"] });
    // Still swapped over several polls: nothing starts.
    await new Promise((r) => setTimeout(r, 60));
    expect([rel.starts, alerts.starts]).toEqual([0, 0]);
    // The suffix phase writes phase "suffix": the next poll starts both, once.
    meta.store.set(`${META_EXPLORER_COPYBACK_PREFIX}logs`, record("suffix"));
    await until(() => rel.starts === 1 && alerts.starts === 1);
    expect(gate.holds(rel)).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect([rel.starts, alerts.starts]).toEqual([1, 1]);
    gate.stop();
  });

  it("an unreadable meta store holds (fail closed) and is read again", async () => {
    const meta = memoryMeta();
    meta.failReads(true);
    const rel = new Consumer("rel");
    const gate = new CopybackConsumerGate({ meta, logger: new NoopLogger(), consumers: [rel], pollMs: 10 });
    await gate.prepare();
    expect(gate.holds(rel)).toBe(true);
    meta.failReads(false);
    await until(() => rel.starts === 1);
    gate.stop();
  });

  it("stop() before the release: the held consumers are never started", async () => {
    const meta = memoryMeta({ [`${META_EXPLORER_COPYBACK_PREFIX}transactions`]: record("swapped") });
    const rel = new Consumer("rel");
    const gate = new CopybackConsumerGate({ meta, logger: new NoopLogger(), consumers: [rel], pollMs: 10 });
    await gate.prepare();
    gate.stop();
    meta.store.delete(`${META_EXPLORER_COPYBACK_PREFIX}transactions`);
    await new Promise((r) => setTimeout(r, 60));
    expect(rel.starts).toBe(0);
  });

  it("polls every 30 s by default", () => {
    expect(COPYBACK_GATE_POLL_MS).toBe(30_000);
  });
});
