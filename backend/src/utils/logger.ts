import type { ILogger, LogMeta } from "../interfaces";
import type { LogLevel } from "../types";
import { safeStringify } from "./json";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface ConsoleLoggerOptions {
  readonly level: LogLevel;
  /** Pretty, human-friendly output vs. one JSON object per line. */
  readonly pretty: boolean;
  /** Optional scope tag prepended to messages (used by child loggers). */
  readonly scope?: string;
}

/**
 * Default logger. Emits structured JSON lines (great for log aggregation) or a
 * compact human-friendly format in pretty mode. Never throws.
 */
export class ConsoleLogger implements ILogger {
  public readonly level: LogLevel;
  private readonly pretty: boolean;
  private readonly scope: string | undefined;

  constructor(options: ConsoleLoggerOptions) {
    this.level = options.level;
    this.pretty = options.pretty;
    this.scope = options.scope;
  }

  public child(scope: string): ILogger {
    const nextScope = this.scope ? `${this.scope}:${scope}` : scope;
    return new ConsoleLogger({ level: this.level, pretty: this.pretty, scope: nextScope });
  }

  public debug(message: string, meta?: LogMeta): void {
    this.write("debug", message, meta);
  }

  public info(message: string, meta?: LogMeta): void {
    this.write("info", message, meta);
  }

  public warn(message: string, meta?: LogMeta): void {
    this.write("warn", message, meta);
  }

  public error(message: string, meta?: LogMeta): void {
    this.write("error", message, meta);
  }

  private write(level: LogLevel, message: string, meta?: LogMeta): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;

    if (this.pretty) {
      const scope = this.scope ? ` [${this.scope}]` : "";
      const metaStr = meta && Object.keys(meta).length ? ` ${safeStringify(meta)}` : "";
      // eslint-disable-next-line no-console
      console.log(`${new Date().toISOString()} ${level.toUpperCase()}${scope} ${message}${metaStr}`);
      return;
    }

    const record = {
      time: new Date().toISOString(),
      level,
      scope: this.scope,
      msg: message,
      ...meta,
    };
    // eslint-disable-next-line no-console
    console.log(safeStringify(record));
  }
}
