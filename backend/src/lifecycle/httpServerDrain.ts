import type { IncomingMessage, Server, ServerResponse } from "node:http";

/**
 * How long a stopping HTTP server waits for the responses in flight before it
 * drops their sockets. Well inside the shutdown drain budget (shutdown.ts), so
 * the server is closed before the pools are.
 */
export const HTTP_CLOSE_GRACE_MS = 5_000;

/**
 * Closes an HTTP server without depending on how its clients use keep-alive.
 *
 * server.close() stops accepting connections and drops the idle ones, but it
 * calls back only once every other socket has ended, and Node never asks a
 * client to end a kept-alive socket. A client that keeps sending requests on
 * one (the web app's fetch pool under load, a dashboard tab polling) holds
 * close() open indefinitely: on Node 24 it had not called back after 15 s of
 * back-to-back requests, all of them served. The shutdown drain then waited
 * its whole budget and closed the pools under requests still being answered
 * (review, 2026-10-07).
 *
 * Once close() is called, every response carries `Connection: close`, and so
 * does every response in flight that has not started its headers yet, so each
 * socket ends after the response it is serving. A socket still open when the
 * grace period runs out (a response that outlives it) is dropped.
 */
export class HttpServerDrain {
  private closing = false;
  /** Responses being served; close() asks their clients to drop the socket after them. */
  private readonly serving = new Set<ServerResponse>();

  constructor(private readonly server: Server) {
    // Ahead of the app's own listener, so even a request the app rejects outright is marked.
    server.prependListener("request", (_req: IncomingMessage, res: ServerResponse) => this.onRequest(res));
  }

  /** True once close() has begun. */
  public get draining(): boolean {
    return this.closing;
  }

  /** Resolves (or rejects, as server.close() does) once every socket has ended. */
  public close(graceMs: number = HTTP_CLOSE_GRACE_MS): Promise<void> {
    this.closing = true;
    for (const res of this.serving) {
      if (!res.headersSent) res.setHeader("Connection", "close");
    }
    return new Promise<void>((resolve, reject) => {
      const drop = setTimeout(() => this.server.closeAllConnections(), Math.max(0, graceMs));
      this.server.close((err) => {
        clearTimeout(drop);
        if (err) reject(err);
        else resolve();
      });
      // close() does this itself from Node 19 on; harmless where it already has.
      this.server.closeIdleConnections();
    });
  }

  private onRequest(res: ServerResponse): void {
    if (this.closing) {
      res.setHeader("Connection", "close");
      return;
    }
    this.serving.add(res);
    res.once("close", () => this.serving.delete(res));
  }
}
