import { afterEach, describe, expect, it, vi } from "vitest";
import type { Express } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ApiServer } from "./ApiServer";
import { NoopLogger } from "../test/kit";
const token = "test-alert-relay-secret";
let server: Server | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve, reject) => server ? server.close((err) => err ? reject(err) : resolve()) : resolve());
  server = undefined;
});
async function boot(configuredToken: string) {
  vi.stubEnv("API_AUTH_TOKEN", configuredToken);
  vi.stubEnv("API_AUTH_ALLOW_LOOPBACK", "true");
  const list = vi.fn(async () => []);
  const api = new ApiServer({ port: 0, apiRateLimitRpm: 0 } as never, {} as never, {} as never,
    {} as never, new NoopLogger(), undefined, undefined, undefined, undefined,
    { repos: { rules: { listByOwner: list } }, config: { maxRulesPerOwner: 20 } } as never);
  const app = (api as unknown as { app: Express }).app;
  server = await new Promise<Server>((resolve) => { const handle = app.listen(0, "127.0.0.1", () => resolve(handle)); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/alerts/rules?owner=0x${"a".repeat(40)}`, list };
}
describe("private alerts relay authentication", () => {
  it("does not accept owner assertions when backend credentials are absent", async () => {
    const h = await boot("");
    for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
      expect((await fetch(h.url, { method })).status).toBe(503);
    }
    expect(h.list).not.toHaveBeenCalled();
  });
  it("requires the exact relay token even for loopback peers", async () => {
    const h = await boot(token);
    expect((await fetch(h.url)).status).toBe(401);
    expect((await fetch(h.url, { headers: { "x-nest-api-token": "wrong" } })).status).toBe(401);
    expect((await fetch(h.url, { headers: { "x-nest-api-token": token } })).status).toBe(200);
    expect(h.list).toHaveBeenCalledTimes(1);
  });
});
