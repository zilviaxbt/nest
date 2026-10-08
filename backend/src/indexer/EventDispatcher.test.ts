import { describe, expect, it } from "vitest";

import { NoopLogger, RecordingLogger } from "../test/kit";
import type { IEventHandler } from "../interfaces";
import type { DecodedEvent } from "../types";
import { EventDispatcher } from "./EventDispatcher";

/**
 * The dispatcher's error contract, which the whole watermark discipline hangs
 * on: handler failures are isolated from EACH OTHER (every handler still sees
 * the event, every flush is still attempted) but never swallowed — dispatch and
 * flush rethrow so LogPoller retries the window instead of advancing the
 * watermark. The old swallow-and-log behavior turned one failed batch insert
 * into permanent silent data loss: the watermark moved on and GapReplayer even
 * deleted its ledger row believing the chunk succeeded.
 */

function handler(over: Partial<IEventHandler> & { name: string }): IEventHandler {
  return {
    events: ["Swap"],
    handleEvent: async () => {},
    ...over,
  };
}

function swapEvent(): DecodedEvent {
  return {
    abi: "UniswapV2Pair",
    contract: "0xpool",
    block: 100,
    ts: 1_700_000_000,
    txHash: "0xtx",
    logIndex: 0,
    event: "Swap",
    signature: "Swap(...)",
    args: {},
  } as unknown as DecodedEvent;
}

describe("EventDispatcher error propagation", () => {
  it("delivers the event to every handler even when an earlier one throws, then rethrows", async () => {
    const dispatcher = new EventDispatcher(new NoopLogger());
    const seen: string[] = [];
    dispatcher.register(
      handler({
        name: "boom",
        handleEvent: async () => {
          seen.push("boom");
          throw new Error("insert failed");
        },
      }),
    );
    dispatcher.register(
      handler({
        name: "after",
        handleEvent: async () => {
          seen.push("after");
        },
      }),
    );

    await expect(dispatcher.dispatch(swapEvent())).rejects.toThrow(/boom.*insert failed/);
    // Isolation between handlers survives: the second one still ran.
    expect(seen).toEqual(["boom", "after"]);
  });

  it("resolves quietly when every handler succeeds", async () => {
    const dispatcher = new EventDispatcher(new NoopLogger());
    dispatcher.register(handler({ name: "ok" }));
    await expect(dispatcher.dispatch(swapEvent())).resolves.toBeUndefined();
  });

  it("attempts EVERY handler's flush before failing, then rethrows", async () => {
    const dispatcher = new EventDispatcher(new NoopLogger());
    const flushed: string[] = [];
    dispatcher.register(
      handler({
        name: "failing-flush",
        flush: async () => {
          flushed.push("failing-flush");
          throw new Error("db down");
        },
      }),
    );
    dispatcher.register(
      handler({
        name: "healthy-flush",
        flush: async () => {
          flushed.push("healthy-flush");
        },
      }),
    );

    // The healthy handler flushed its buffer BEFORE the aggregate throw — one
    // bad handler must not strand a sibling's buffered writes.
    await expect(dispatcher.flush()).rejects.toThrow(/failing-flush.*db down/);
    expect(flushed).toEqual(["failing-flush", "healthy-flush"]);
  });

  it("flush resolves quietly when all handlers flush clean", async () => {
    const dispatcher = new EventDispatcher(new NoopLogger());
    dispatcher.register(handler({ name: "ok", flush: async () => {} }));
    await expect(dispatcher.flush()).resolves.toBeUndefined();
  });
});

describe("EventDispatcher at shutdown", () => {
  /**
   * 2026-10-07 22:30Z: every restart of the node-VM indexer logged "Handler
   * threw while processing event ... SwapIndexer" at ERROR, because the pools
   * closed under a live window still dispatching. A handler that meets the
   * closed store is now a debug line; the batch still fails, so the window's
   * watermark never moves past it.
   */
  it("logs a handler failing on a closed store at debug, and still fails the batch", async () => {
    const logger = new RecordingLogger();
    const dispatcher = new EventDispatcher(logger);
    dispatcher.register(
      handler({
        name: "SwapIndexer",
        handleEvent: async () => {
          throw new Error("Cannot use a pool after calling end on the pool");
        },
      }),
    );

    await expect(dispatcher.dispatch(swapEvent())).rejects.toThrow(/SwapIndexer.*Cannot use a pool/);
    expect(logger.at("error")).toEqual([]);
    const failures = logger.at("debug").filter((l) => l.message === "Handler threw while processing event");
    expect(failures.map((l) => l.meta?.handler)).toEqual(["SwapIndexer"]);
  });

  it("keeps any other handler failure at error", async () => {
    const logger = new RecordingLogger();
    const dispatcher = new EventDispatcher(logger);
    dispatcher.register(
      handler({
        name: "SwapIndexer",
        handleEvent: async () => {
          throw new Error("duplicate key value violates unique constraint");
        },
        flush: async () => {
          throw new Error("Connection terminated unexpectedly");
        },
      }),
    );

    await expect(dispatcher.dispatch(swapEvent())).rejects.toThrow();
    await expect(dispatcher.flush()).rejects.toThrow();
    expect(logger.at("error").map((l) => l.message)).toEqual([
      "Handler threw while processing event",
      "Handler flush failed",
    ]);
  });
});
