import type { IChainClient, ILogDecoder, ILogger, IMetaRepository, LogFilter } from "../interfaces";
import { V4_INITIALIZE_TOPIC } from "../indexer/abis/uniswapV4PoolManager";
import type { DecodedEvent, Log } from "../types";
import { V4PoolIndexer } from "../indexers/v4/V4PoolIndexer";

/** Test-only fakes shared by the v4 walk/prepass suites. */

export const MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
export const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";

/** A PoolId whose synthetic (first-20-byte) address is unique per (block, index). */
export function poolIdAt(block: number, index = 0): string {
  return `0x${block.toString(16).padStart(10, "0")}${index.toString(16).padStart(4, "0")}${"ab".repeat(25)}`;
}

export function addressAt(block: number, index = 0): string {
  return poolIdAt(block, index).slice(0, 42);
}

export interface LoggedLine {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  meta?: Record<string, unknown>;
}

export function recordingLogger(lines: LoggedLine[] = []): ILogger & { lines: LoggedLine[] } {
  const logger = {
    lines,
    debug: (msg: string, meta?: Record<string, unknown>) => void lines.push({ level: "debug", msg, meta }),
    info: (msg: string, meta?: Record<string, unknown>) => void lines.push({ level: "info", msg, meta }),
    warn: (msg: string, meta?: Record<string, unknown>) => void lines.push({ level: "warn", msg, meta }),
    error: (msg: string, meta?: Record<string, unknown>) => void lines.push({ level: "error", msg, meta }),
    child: () => logger,
  };
  return logger as never;
}

export function memoryMeta(initial: Record<string, string> = {}): IMetaRepository & {
  store: Map<string, string>;
  writes: Array<[string, string]>;
} {
  const store = new Map(Object.entries(initial));
  const writes: Array<[string, string]> = [];
  return {
    store,
    writes,
    get: async (key) => store.get(key),
    set: async (key, value) => {
      writes.push([key, value]);
      store.set(key, value);
    },
    getNumber: async (key) => {
      const raw = store.get(key);
      return raw === undefined ? undefined : Number(raw);
    },
    setNumber: async (key, value) => {
      writes.push([key, String(value)]);
      store.set(key, String(value));
    },
  };
}

export function initializeLog(block: number, index = 0, address = MANAGER): Log {
  return {
    blockNumber: block,
    index,
    address,
    topics: [V4_INITIALIZE_TOPIC],
    data: "0x",
    transactionHash: `0xtx${block}-${index}`,
    blockHash: `0xbh${block}`,
  } as unknown as Log;
}

/** Decodes the fake Initialize logs above (no ABI round trip). */
export const initializeDecoder: ILogDecoder = {
  decode: (log: Log): DecodedEvent | null => {
    if (log.topics[0] !== V4_INITIALIZE_TOPIC) return null;
    return {
      block: log.blockNumber,
      ts: 0,
      blockHash: log.blockHash,
      txHash: log.transactionHash,
      logIndex: log.index,
      contract: log.address,
      event: "Initialize",
      signature: "Initialize(...)",
      abi: "UniswapV4PoolManager",
      args: {
        id: poolIdAt(log.blockNumber, log.index),
        currency0: "0x0000000000000000000000000000000000000000",
        currency1: "0x00000000000000000000000000000000000000aa",
        hooks: "0x0000000000000000000000000000000000000000",
        fee: 3000,
        tickSpacing: 60,
        sqrtPriceX96: "79228162514264337593543950336",
        tick: 0,
      },
    };
  },
};

export interface FakeChain extends IChainClient {
  head: number;
  logs: Log[];
  getLogsCalls: LogFilter[];
  /** Throw for any range that includes one of these blocks. */
  failingBlocks: Set<number>;
  timestampCalls: number;
}

export function fakeChain(head: number, logs: Log[]): FakeChain {
  const chain = {
    head,
    logs,
    getLogsCalls: [] as LogFilter[],
    failingBlocks: new Set<number>(),
    timestampCalls: 0,
    getBlockNumber: async () => chain.head,
    getLogs: async (filter: LogFilter) => {
      chain.getLogsCalls.push(filter);
      for (const b of chain.failingBlocks) {
        if (b >= filter.fromBlock && b <= filter.toBlock) throw new Error(`boom at ${b}`);
      }
      const addresses = new Set(([] as string[]).concat(filter.address ?? []).map((a) => a.toLowerCase()));
      const topic0 = filter.topics?.[0];
      return chain.logs.filter(
        (l) =>
          l.blockNumber >= filter.fromBlock &&
          l.blockNumber <= filter.toBlock &&
          (addresses.size === 0 || addresses.has(l.address.toLowerCase())) &&
          (topic0 === undefined || topic0 === null || ([] as string[]).concat(topic0).includes(l.topics[0])),
      );
    },
    getBlockTimestamp: async (block: number) => {
      chain.timestampCalls += 1;
      return 1_700_000_000 + block;
    },
  };
  return chain as unknown as FakeChain;
}

/** In-memory pairs behind a REAL V4PoolIndexer (the live registration path). */
export function fakePools(preRegistered: string[] = [], onCreate?: (address: string) => void) {
  const known = new Set(preRegistered.map((a) => a.toLowerCase()));
  const created: string[] = [];
  const pairService = {
    createFromV4Initialize: async (args: { poolId: string }) => {
      const address = args.poolId.slice(0, 42);
      created.push(address);
      known.add(address);
      onCreate?.(address);
      return {} as never;
    },
    knownAmong: async (addresses: readonly string[]) =>
      new Set(addresses.map((a) => a.toLowerCase()).filter((a) => known.has(a))),
  };
  const indexer = new V4PoolIndexer(pairService as never, [MANAGER], WETH, recordingLogger());
  return { indexer, known, created };
}

export const v4Registry = {
  topicsForEvents: (events: string[]) => (events.includes("Initialize") ? [V4_INITIALIZE_TOPIC] : []),
} as never;
