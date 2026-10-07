import { Database, createSqliteDexAdapter } from "../database";
import { createSqliteExplorerAdapter } from "../database/repositories/explorer";
import type { ILogger, LogMeta } from "../interfaces";
import type { LogLevel, RpcBlock, RpcReceipt } from "../types";

/** Silent logger for tests. */
export class NoopLogger implements ILogger {
  public readonly level = "error" as const;
  debug(_m: string, _meta?: LogMeta): void {}
  info(_m: string, _meta?: LogMeta): void {}
  warn(_m: string, _meta?: LogMeta): void {}
  error(_m: string, _meta?: LogMeta): void {}
  child(): ILogger {
    return this;
  }
}

/** One line a {@link RecordingLogger} kept. */
export interface RecordedLogLine {
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
  readonly meta?: LogMeta;
}

/** Keeps every line its tree of child loggers writes, for assertions on levels. */
export class RecordingLogger implements ILogger {
  public readonly level = "debug" as const;

  constructor(
    public readonly lines: RecordedLogLine[] = [],
    private readonly scope = "",
  ) {}

  debug(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "debug", scope: this.scope, message, meta });
  }
  info(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "info", scope: this.scope, message, meta });
  }
  warn(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "warn", scope: this.scope, message, meta });
  }
  error(message: string, meta?: LogMeta): void {
    this.lines.push({ level: "error", scope: this.scope, message, meta });
  }
  child(scope: string): ILogger {
    return new RecordingLogger(this.lines, this.scope ? `${this.scope}:${scope}` : scope);
  }

  /** The lines written at `level`, from this logger or any of its children. */
  public at(level: LogLevel): RecordedLogLine[] {
    return this.lines.filter((line) => line.level === level);
  }
}

export function makeEnv() {
  const logger = new NoopLogger();
  const db = new Database(":memory:", logger);
  const repos = createSqliteDexAdapter(db);
  // The async explorer seam over SQLite — the same adapter production uses, so
  // tests exercise the interface every consumer depends on.
  const explorer = createSqliteExplorerAdapter(db, repos.meta);
  return { db, repos, explorer, logger };
}

/** Pad a 20-byte address into a 32-byte topic. */
export function topic(address: string): string {
  return "0x" + address.slice(2).toLowerCase().padStart(64, "0");
}

/** Encode a uint256 amount into 32-byte hex data. */
export function uint(amount: bigint): string {
  return "0x" + amount.toString(16).padStart(64, "0");
}

/** Minimal fake chain client for CoreIndexer tests. */
export function fakeClient(opts: {
  head?: number;
  blocks?: Record<number, RpcBlock>;
  receipts?: Record<string, RpcReceipt>;
  balances?: Record<string, bigint>;
}) {
  return {
    getBlockNumber: async () => opts.head ?? 0,
    getLogs: async () => [],
    getBlockTimestamp: async (n: number) => opts.blocks?.[n]?.timestamp ?? 0,
    call: async () => "0x",
    getBalance: async (a: string) => opts.balances?.[a.toLowerCase()] ?? 0n,
    getNetwork: async () => ({ chainId: 4663, name: "robinhood" }),
    getBlockWithTransactions: async (n: number) => opts.blocks?.[n] ?? null,
    getTransactionReceipt: async (h: string) => opts.receipts?.[h.toLowerCase()] ?? null,
    getCode: async () => "0x",
  };
}
