import { describe, expect, it, vi } from "vitest";

import type { LogFilter } from "../../interfaces";
import type { DecodedEvent, LaunchConfig, Log } from "../../types";
import { memoryMeta, recordingLogger } from "../../test/v4Fakes";
import { LaunchBackfiller } from "./LaunchBackfiller";

/**
 * The deep scan marks itself done in meta and never runs again, so a stop
 * that cuts it short must not leave that marker behind: an interrupted probe
 * finds "no launches" and an interrupted enrichment loop indexes a prefix —
 * neither says anything about the chain.
 */

const FACTORY = "0x00000000000000000000000000000000000fac70";
const TOPIC = "0x7e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e";
const META_KEY = "launchBackfillFor";
const config: LaunchConfig = {
  factories: [FACTORY],
  launchpadUrl: "",
  graduationTargetNative: 0,
  lookbackBlocks: 300_000,
  synthDisabled: false,
};
const registry = { topicsForEvents: () => [TOPIC] } as never;

function launchLog(block: number): Log {
  return {
    blockNumber: block,
    index: 0,
    address: FACTORY,
    topics: [TOPIC],
    data: "0x",
    transactionHash: `0xlaunch${block}`,
    blockHash: `0xbh${block}`,
  } as unknown as Log;
}
const decoder = {
  decode: (log: Log): DecodedEvent =>
    ({ block: log.blockNumber, event: "TokenLaunched", args: { token: `0xtoken${log.blockNumber}` } }) as never,
};

describe("LaunchBackfiller stop handling", () => {
  it("does not mark the scan done when a stop interrupts the newest-launch probe", async () => {
    const meta = memoryMeta();
    const ref: { current?: LaunchBackfiller } = {};
    const calls: LogFilter[] = [];
    const client = {
      getBlockNumber: async () => 1_000_000,
      getLogs: async (f: LogFilter) => {
        calls.push(f);
        void ref.current?.stop();
        return [];
      },
      getBlockTimestamp: async () => 0,
    };
    const backfiller = (ref.current = new LaunchBackfiller(
      client as never,
      decoder,
      { handleEvent: async () => {} } as never,
      meta,
      registry,
      config,
      recordingLogger(),
    ));
    await backfiller.start();
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));

    expect(meta.store.get(META_KEY)).toBeUndefined();
  });

  it("does not mark the scan done when a stop interrupts the enrichment loop", async () => {
    const meta = memoryMeta();
    const ref: { current?: LaunchBackfiller } = {};
    const handled: number[] = [];
    const client = {
      getBlockNumber: async () => 1_000_000,
      getLogs: async (f: LogFilter) =>
        [launchLog(999_000), launchLog(998_000), launchLog(997_000)].filter(
          (l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock,
        ),
      getBlockTimestamp: async () => 0,
    };
    const launchIndexer = {
      handleEvent: async (e: DecodedEvent) => {
        handled.push(e.block);
        void ref.current?.stop();
      },
    };
    const backfiller = (ref.current = new LaunchBackfiller(
      client as never,
      decoder,
      launchIndexer as never,
      meta,
      registry,
      config,
      recordingLogger(),
    ));
    await backfiller.start();
    await vi.waitFor(() => expect(handled.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));

    expect(handled).toEqual([999_000]);
    expect(meta.store.get(META_KEY)).toBeUndefined();
  });

  it("still marks a scan that ran to the end", async () => {
    const meta = memoryMeta();
    const handled: number[] = [];
    const client = {
      getBlockNumber: async () => 1_000_000,
      getLogs: async (f: LogFilter) =>
        [launchLog(999_000), launchLog(998_000)].filter(
          (l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock,
        ),
      getBlockTimestamp: async () => 0,
    };
    const backfiller = new LaunchBackfiller(
      client as never,
      decoder,
      { handleEvent: async (e: DecodedEvent) => void handled.push(e.block) } as never,
      meta,
      registry,
      config,
      recordingLogger(),
    );
    await backfiller.start();
    await vi.waitFor(() => expect(meta.store.get(META_KEY)).toBe(FACTORY));
    expect(handled).toEqual([999_000, 998_000]);
  });
});
