import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NoopLogger } from "../test/kit";
import { MonitoringServer } from "./MonitoringServer";
const token = "test-monitor-secret-with-enough-entropy";
let server: MonitoringServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });
async function boot(ingestToken: string | undefined) {
  const metrics = { snapshot: vi.fn(async () => ({ status: "ok" })) };
  const history = { query: vi.fn(() => []) };
  const sql = { listSources: vi.fn(() => []), close: vi.fn(async () => undefined) };
  server = new MonitoringServer({ enabled: true, port: 0, host: "127.0.0.1", ingestToken } as never,
    metrics as never, history as never, {} as never, {} as never, new NoopLogger(),
    undefined, undefined, undefined, sql as never);
  await server.start();
  const handle = (server as unknown as { server: Server }).server;
  return { url: `http://127.0.0.1:${(handle.address() as AddressInfo).port}`, metrics, sql };
}
describe("monitor authentication", () => {
  it("fails closed when the token is unset, including on loopback", async () => {
    const h = await boot(undefined);
    for (const path of ["/", "/db", "/db/sources", "/db/tables", "/db/schema", "/db/search", "/metrics.json", "/warroom.json", "/controls.json"]) {
      expect((await fetch(h.url + path)).status).toBe(503);
    }
    expect((await fetch(h.url + "/ingest/swap-events", { method: "POST" })).status).toBe(503);
    expect((await fetch(h.url + "/health")).status).toBe(200);
    expect(h.metrics.snapshot).not.toHaveBeenCalled();
  });
  it("requires credentials for all ops routes and supports the dashboard through Basic auth", async () => {
    const h = await boot(token);
    const rejected = await fetch(h.url + "/db/sources");
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("www-authenticate")).toContain("Basic");
    expect((await fetch(h.url + "/db/sources", { headers: { "x-nest-ops-token": token } })).status).toBe(200);
    expect((await fetch(h.url + "/metrics.json", { headers: { authorization: `Basic ${Buffer.from("ops:" + token).toString("base64")}` } })).status).toBe(200);
    expect((await fetch(h.url + "/db/sources", { headers: { "x-nest-ops-token": "bad", "x-forwarded-for": "127.0.0.1" } })).status).toBe(401);
  });
});
