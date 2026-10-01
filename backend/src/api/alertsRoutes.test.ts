import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import express from "express";
import { afterEach, describe, expect, it } from "vitest";

import { resolveExternalChannels } from "../alerts/externalChannels";
import type { IAlertsRepositories } from "../database/repositories/PgAlertsRepositories";
import type { AlertsConfig, NestRole } from "../types";
import { NoopLogger } from "../test/kit";
import { createAlertsRouter, type AlertsApiDeps } from "./alertsRoutes";

/**
 * The two delivery-facing reads on the backend alerts router: the config-only
 * channel capability (no owner, no secrets) and the health surface's channel
 * COUNTS. Express on an ephemeral port, the way ApiServer.test.ts drives it.
 */

const BOT_TOKEN = `123456789:${"S".repeat(35)}`;
const CONTACT_KEY = Buffer.alloc(32, 3).toString("base64");

function alertsConfig(over: Partial<AlertsConfig> = {}): AlertsConfig {
  return {
    enabled: true,
    maxRulesPerOwner: 30,
    telegramEnabled: false,
    telegramBotToken: undefined,
    telegramBotUsername: undefined,
    discordEnabled: false,
    contactKey: undefined,
    ...over,
  } as unknown as AlertsConfig;
}

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function serve(config: AlertsConfig, role: NestRole | null, counts = { contacts: {}, queued: 0 }) {
  const repos = {
    contacts: { countByChannel: async () => counts.contacts },
    outbox: { countQueued: async () => counts.queued },
  } as unknown as IAlertsRepositories;
  const deps: AlertsApiDeps = {
    repos,
    explorerMeta: { getNumber: async () => undefined } as never,
    dexMeta: { getNumber: () => undefined } as never,
    config,
    ...(role ? { externalChannels: resolveExternalChannels(config, role) } : {}),
  };
  const app = express();
  app.use("/api/alerts", createAlertsRouter(deps, new NoopLogger()));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/alerts${path}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, raw: res };
  };
}

describe("GET /api/alerts/channels — the config-only capability", () => {
  it("both flags off: both unavailable, no username", async () => {
    const get = await serve(alertsConfig({ telegramBotUsername: "NestAlertsBot" }), "api");
    const { status, body } = await get("/channels");
    expect(status).toBe(200);
    expect(body).toEqual({ telegram: { available: false, botUsername: null }, discord: { available: false } });
  });

  it("needs no owner and carries no other field", async () => {
    const get = await serve(
      alertsConfig({ telegramEnabled: true, telegramBotUsername: "NestAlertsBot", discordEnabled: true, contactKey: CONTACT_KEY }),
      "api",
    );
    const { status, body } = await get("/channels");
    expect(status).toBe(200);
    expect(body).toEqual({ telegram: { available: true, botUsername: "NestAlertsBot" }, discord: { available: true } });
  });

  it("per role: the api role needs the username for Telegram and the contact key for Discord", async () => {
    const telegramNoName = await serve(alertsConfig({ telegramEnabled: true, telegramBotToken: BOT_TOKEN }), "api");
    expect((await telegramNoName("/channels")).body).toEqual({
      telegram: { available: false, botUsername: null },
      discord: { available: false },
    });
  });

  it("a flag on without what this role needs reads unavailable, never half-on", async () => {
    const get = await serve(alertsConfig({ discordEnabled: true, contactKey: "not-a-key" }), "api");
    expect((await get("/channels")).body).toEqual({
      telegram: { available: false, botUsername: null },
      discord: { available: false },
    });
  });

  it("without availability wired at all, both read unavailable", async () => {
    const get = await serve(alertsConfig({ telegramEnabled: true, telegramBotUsername: "NestAlertsBot" }), null);
    expect((await get("/channels")).body).toEqual({
      telegram: { available: false, botUsername: null },
      discord: { available: false },
    });
  });

  it("never serves a secret, whatever the config holds", async () => {
    const get = await serve(
      alertsConfig({
        telegramEnabled: true,
        telegramBotToken: BOT_TOKEN,
        telegramBotUsername: "NestAlertsBot",
        discordEnabled: true,
        contactKey: CONTACT_KEY,
      }),
      "all",
    );
    const text = JSON.stringify((await get("/channels")).body);
    expect(text).not.toContain(BOT_TOKEN.split(":")[1]);
    expect(text).not.toContain(CONTACT_KEY);
  });
});

describe("GET /api/alerts/health — channel counts only", () => {
  it("adds contacts per channel and the queued outbox depth, zero-filled", async () => {
    const get = await serve(alertsConfig(), "api", { contacts: { TELEGRAM: 3 }, queued: 7 });
    const { status, body } = await get("/health");
    expect(status).toBe(200);
    expect(body.channels).toEqual({ contacts: { TELEGRAM: 3, DISCORD: 0 }, outboxQueued: 7 });
    // The pre-existing fields are untouched.
    expect(Object.keys(body)).toEqual(["enabled", "heartbeat", "watermarks", "lag", "sources", "channels"]);
  });

  it("a missing delivery table (api restarted before the explorer applied the schema) reads null, not a 500", async () => {
    const repos = {
      contacts: { countByChannel: async () => ({}) },
      outbox: {
        countQueued: async () => {
          throw new Error('relation "alert_outbox" does not exist');
        },
      },
    } as unknown as IAlertsRepositories;
    const app = express();
    app.use(
      "/api/alerts",
      createAlertsRouter(
        {
          repos,
          explorerMeta: { getNumber: async () => undefined } as never,
          dexMeta: { getNumber: () => undefined } as never,
          config: alertsConfig(),
        },
        new NoopLogger(),
      ),
    );
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/alerts/health`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { channels: unknown }).channels).toBeNull();
  });
});
