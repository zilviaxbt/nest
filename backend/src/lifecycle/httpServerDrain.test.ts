import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { keepAliveLoad, settlesWithin } from "../test/kit";
import { HTTP_CLOSE_GRACE_MS, HttpServerDrain } from "./httpServerDrain";
import { SHUTDOWN_DRAIN_MS } from "./shutdown";

/**
 * A stopping server used to wait on server.close(), which a client that keeps
 * reusing a kept-alive socket never lets call back: the drain waited its whole
 * budget and the pools closed under requests still being served (review,
 * 2026-10-07; measured on Node 24 with back-to-back requests).
 */
describe("HttpServerDrain", () => {
  let server: Server | undefined;
  let load: ReturnType<typeof keepAliveLoad> | undefined;

  afterEach(() => {
    load?.stop();
    load = undefined;
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  /**
   * A server whose every response takes `ms`, the shape of an API call that reads the database.
   * `answering()` is how many requests it is holding, none of them answered yet.
   */
  async function slowServer(ms: number): Promise<{ drain: HttpServerDrain; url: string; answering: () => number }> {
    let answering = 0;
    server = createServer((_req, res) => {
      answering += 1;
      setTimeout(() => {
        answering -= 1;
        res.end("ok");
      }, ms);
    });
    const drain = new HttpServerDrain(server);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return { drain, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, answering: () => answering };
  }

  it("closes under back-to-back keep-alive requests once the responses in flight have gone out", async () => {
    const { drain, url, answering } = await slowServer(50);
    load = keepAliveLoad(url, { sockets: 4 });
    await load.served(8); // every socket has been reused at least once
    // Close only while every socket has a request in the handler. Between a response and the next request
    // reaching the server, a socket is idle to it, so close() drops it and the request already sent on it
    // meets a reset. A close that landed there on every socket left no response to wait for, and the test
    // timed out (CI, 2026-10-08).
    await vi.waitFor(() => expect(answering()).toBe(4), { interval: 5 });
    const before = load.responses.length;

    expect(drain.draining).toBe(false);
    const closing = drain.close();
    expect(drain.draining).toBe(true);
    expect(await settlesWithin(closing, 2_000)).toBe("settled");
    await closing;
    await load.served(before + 4); // the client reads the four responses that were in flight
    expect(load.responses.slice(before)).toEqual(Array(4).fill({ status: 200, connection: "close" }));
  });

  it("asks the client of a response in flight to drop its socket, and closes right after it", async () => {
    let answer!: () => void;
    const entered = new Promise<void>((resolve) => {
      server = createServer((_req, res) => {
        answer = () => res.end("ok");
        resolve();
      });
    });
    const drain = new HttpServerDrain(server!);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/`;
    load = keepAliveLoad(url, { sockets: 1 });
    await entered;

    const closing = drain.close();
    expect(await settlesWithin(closing, 50)).toBe("pending"); // waits for the response in flight
    answer();
    expect(await settlesWithin(closing, 1_000)).toBe("settled");
    await load.served(1);
    expect(load.responses[0]).toEqual({ status: 200, connection: "close" });
  });

  it("drops a response that outlives the grace period, so the close still ends", async () => {
    server = createServer(() => {
      // Never answers.
    });
    const drain = new HttpServerDrain(server);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const dropped = new Promise<string>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/" }, () => resolve("answered"));
      req.on("error", (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message));
      req.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 20)); // the request is in flight

    const started = Date.now();
    await drain.close(50);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await dropped).toBe("ECONNRESET");
  });

  it("leaves the pools time to close after it: the grace sits well inside the shutdown drain", () => {
    expect(HTTP_CLOSE_GRACE_MS).toBeLessThan(SHUTDOWN_DRAIN_MS);
  });
});
