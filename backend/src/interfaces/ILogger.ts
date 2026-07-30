import type { LogLevel } from "../types";

/** Structured metadata attached to a log line. */
export type LogMeta = Record<string, unknown>;

/**
 * Logging abstraction. Implementations must never throw. Injected everywhere so
 * components never call `console.*` directly, keeping output format centralized.
 */
export interface ILogger {
  debug(message: string, meta?: LogMeta): void;
  info(message: string, meta?: LogMeta): void;
  warn(message: string, meta?: LogMeta): void;
  error(message: string, meta?: LogMeta): void;
  /** Create a child logger that prefixes/tags every line with a scope. */
  child(scope: string): ILogger;
  /** Minimum level currently emitted. */
  readonly level: LogLevel;
}
