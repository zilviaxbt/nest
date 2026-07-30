/**
 * Anything with a start/stop lifecycle (indexers, the API server, future
 * engines). A uniform contract makes orchestration and graceful shutdown simple.
 */
export interface ILifecycle {
  start(): Promise<void>;
  stop(): Promise<void>;
}
