import { describe, expect, it } from "vitest";

import type { IExplorerMeta } from "../database/repositories/explorer";
import { NoopLogger } from "../test/kit";
import type { OpsNotifyConfig } from "../types";
import { META_OPS_NOTIFY_CONFIG, applyOpsNotifyPatch, resolveOpsNotifyKeys, type ResolvedOpsNotifyConfig } from "./opsNotifyConfig";
import {
  OPS_NOTIFY_CONFIG_STUCK_READ_MS,
  OpsNotifyConfigStore,
  createOpsNotifyProbes,
  type OpsNotifyProbes,
} from "./opsNotifyStore";

const DC_ID = "112233445566778899";
const DC_TOKEN = "Zq7Kx2Lm9Pw4Rt6Yb1Nc8Vd3Hs5Jf0Ga-Ue_Io2Ty7Re4Wq9Lk3Mn6Bv1Cx8Zs5Ad0Fg";
const DC_URL = `https://discord.com/api/webhooks/${DC_ID}/${DC_TOKEN}`;
const TG_TOKEN = "7123456789:AAHq9Zr2Xw7Lm4Kp1Nv8Bt3Yc6Js5Df0Ge-Hu_Io";

const ENV: OpsNotifyConfig = {
  enabled: true,
  webhookUrl: "https://hooks.example.test/secret",
  format: "generic",
  telegramChatId: undefined,
  remindHours: 24,
  heartbeatUrl: undefined,
  configKey: Buffer.alloc(32, 9).toString("base64"),
};
const KEYS = resolveOpsNotifyKeys(ENV, undefined);
const OK_PROBES: OpsNotifyProbes = { discord: async () => ({ ok: true }), telegram: async () => ({ ok: true }) };
const DISCORD_ON = { enabled: true, discord: { enabled: true, webhookUrl: DC_URL } };

interface ControlledMeta extends IExplorerMeta {
  readonly store: Map<string, string>;
  /** When set, the next get() waits for this promise before answering. */
  hold: Promise<void> | undefined;
  /** When set, get() never settles. */
  hang: boolean;
  gets: number;
}

function controlledMeta(): ControlledMeta {
  const store = new Map<string, string>();
  const meta: ControlledMeta = {
    store,
    hold: undefined,
    hang: false,
    gets: 0,
    get: async (key) => {
      meta.gets += 1;
      if (meta.hang) return new Promise<string | undefined>(() => undefined);
      const hold = meta.hold;
      const value = store.get(key);
      if (hold) {
        meta.hold = undefined;
        await hold;
      }
      return value;
    },
    set: async (key, value) => {
      store.set(key, value);
    },
    getNumber: async () => undefined,
    setNumber: async () => undefined,
  };
  return meta;
}

function makeStore(meta: IExplorerMeta, options: { probes?: OpsNotifyProbes; clock?: () => number; readTimeoutMs?: number } = {}) {
  const published: ResolvedOpsNotifyConfig[] = [];
  const store = new OpsNotifyConfigStore(meta, ENV, KEYS, new NoopLogger(), { probes: OK_PROBES, ...options });
  store.subscribe((r) => published.push(r));
  return { store, published };
}

function recordRaw(body: unknown): string {
  const r = applyOpsNotifyPatch(undefined, body, ENV, KEYS, { now: 1, updatedBy: "dashboard" });
  if (!r.ok) throw new Error(`fixture: ${r.error}`);
  return r.raw;
}

describe("OpsNotifyConfigStore", () => {
  it("starts on env, adopts a stored record at boot, and publishes only real changes", async () => {
    const meta = controlledMeta();
    meta.store.set(META_OPS_NOTIFY_CONFIG, recordRaw(DISCORD_ON));
    const { store, published } = makeStore(meta);
    expect(store.current.source).toBe("env");
    expect(await store.boot()).toBe("read");
    expect(store.current.source).toBe("meta");
    expect(store.current.effective.discordWebhookUrl).toBe(DC_URL);
    expect(published).toHaveLength(1);
    // Same value again: nothing new to publish.
    await store.refresh();
    expect(published).toHaveLength(1);
  });

  it("bounds the boot read: a hung read leaves env in force, and the re-read resumes once that read counts as stuck", async () => {
    const meta = controlledMeta();
    meta.store.set(META_OPS_NOTIFY_CONFIG, recordRaw(DISCORD_ON));
    meta.hang = true;
    let now = 1_000_000;
    const { store, published } = makeStore(meta, { readTimeoutMs: 20, clock: () => now });
    expect(await store.boot()).toBe("timeout");
    expect(store.current.source).toBe("env");
    expect(published).toHaveLength(0);

    // The hung read is still outstanding: the first pass does not stack another pool waiter.
    meta.hang = false;
    await store.refresh();
    expect(meta.gets).toBe(1);
    expect(store.current.source).toBe("env");
    // Past the stuck window it reads again, and the record applies.
    now += OPS_NOTIFY_CONFIG_STUCK_READ_MS;
    await store.refresh();
    expect(meta.gets).toBe(2);
    expect(store.current.source).toBe("meta");
  });

  it("holds the current resolution when a re-read fails", async () => {
    const meta = controlledMeta();
    meta.store.set(META_OPS_NOTIFY_CONFIG, recordRaw(DISCORD_ON));
    let down = false;
    const flaky: IExplorerMeta = {
      ...meta,
      get: async (key) => {
        if (down) throw new Error("pg down");
        return meta.get(key);
      },
    };
    const { store, published } = makeStore(flaky);
    await store.boot();
    expect(store.current.source).toBe("meta");
    // Reset elsewhere while this process cannot read: it keeps paging as it was.
    down = true;
    meta.store.set(META_OPS_NOTIFY_CONFIG, "");
    await store.refresh();
    expect(store.current.source).toBe("meta");
    expect(published).toHaveLength(1);
    down = false;
    await store.refresh();
    expect(store.current.source).toBe("env");
    expect(published.map((r) => r.source)).toEqual(["meta", "env"]);
  });

  it("a re-read that started before a save cannot publish the older value after it", async () => {
    const meta = controlledMeta();
    const { store, published } = makeStore(meta);
    await store.boot(); // absent → env, nothing published
    let release!: () => void;
    meta.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const staleRead = store.refresh(); // reads "absent", then waits
    const saved = await store.save(DISCORD_ON);
    expect(saved.ok).toBe(true);
    release();
    await staleRead;
    expect(store.current.source).toBe("meta");
    expect(published.map((r) => r.source)).toEqual(["meta"]);
  });

  it("save refuses bad input and probe failures without writing; reset publishes env", async () => {
    const meta = controlledMeta();
    const probes: OpsNotifyProbes = {
      discord: async () => ({ ok: false, platformCode: 10015, failure: "terminal", detail: "http 404 — discord 10015 — Unknown Webhook" }),
      telegram: async () => {
        throw new Error(`boom ${TG_TOKEN}`);
      },
    };
    const { store, published } = makeStore(meta, { probes });
    const bad = await store.save({ discord: { webhookUrl: 42 } });
    expect(bad).toMatchObject({ ok: false, status: 400, field: "discord.webhookUrl" });
    const dead = await store.save(DISCORD_ON);
    expect(dead).toMatchObject({ ok: false, status: 422, field: "discord.webhookUrl", platformCode: 10015, failure: "terminal" });
    // A probe that throws is a refusal too, and its message (which may quote the secret) is not passed on.
    const threw = await store.save({ enabled: true, telegram: { enabled: true, botToken: TG_TOKEN, chatId: "-1001234567890" } });
    expect(threw).toMatchObject({ ok: false, status: 422, field: "telegram.botToken", platformCode: null });
    expect(JSON.stringify(threw)).not.toContain(TG_TOKEN.split(":")[1]);
    expect(meta.store.has(META_OPS_NOTIFY_CONFIG)).toBe(false);
    expect(published).toHaveLength(0);

    const ok = new OpsNotifyConfigStore(meta, ENV, KEYS, new NoopLogger(), { probes: OK_PROBES });
    const okPublished: ResolvedOpsNotifyConfig[] = [];
    ok.subscribe((r) => okPublished.push(r));
    expect((await ok.save(DISCORD_ON)).ok).toBe(true);
    const reset = await ok.reset();
    expect(reset.ok).toBe(true);
    expect(meta.store.get(META_OPS_NOTIFY_CONFIG)).toBe("");
    expect(okPublished.map((r) => r.source)).toEqual(["meta", "env"]);
  });

  it("answers 503 when explorer meta cannot be read or written, changing nothing", async () => {
    const meta = controlledMeta();
    const unreadable: IExplorerMeta = { ...meta, get: async () => Promise.reject(new Error("pg down")) };
    const r1 = await makeStore(unreadable).store.save(DISCORD_ON);
    expect(r1).toMatchObject({ ok: false, status: 503 });
    const unwritable: IExplorerMeta = { ...meta, set: async () => Promise.reject(new Error("pg down")) };
    const { store, published } = makeStore(unwritable);
    expect(await store.save(DISCORD_ON)).toMatchObject({ ok: false, status: 503 });
    expect(await store.reset()).toMatchObject({ ok: false, status: 503 });
    expect(store.current.source).toBe("env");
    expect(published).toHaveLength(0);
  });
});

describe("createOpsNotifyProbes", () => {
  function recordingFetch(response: () => Response): { fetchImpl: typeof fetch; calls: Array<{ url: string; method: string }> } {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" });
      return response();
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  it("checks a Discord webhook with a GET (posts nothing) and reports Discord's code", async () => {
    const live = recordingFetch(() => new Response(JSON.stringify({ id: DC_ID, type: 1, name: "ops" }), { status: 200 }));
    expect(await createOpsNotifyProbes(live.fetchImpl).discord(DC_URL)).toEqual({ ok: true });
    expect(live.calls).toEqual([{ url: DC_URL, method: "GET" }]);

    const dead = recordingFetch(() => new Response(JSON.stringify({ code: 10015, message: "Unknown Webhook" }), { status: 404 }));
    const outcome = await createOpsNotifyProbes(dead.fetchImpl).discord(DC_URL);
    expect(outcome).toMatchObject({ ok: false, platformCode: 10015, failure: "terminal" });
    expect(JSON.stringify(outcome)).not.toContain(DC_TOKEN.slice(0, 8));
  });

  it("checks a Telegram token with getMe and reports Telegram's error_code", async () => {
    const live = recordingFetch(() => new Response(JSON.stringify({ ok: true, result: { id: 7123456789, is_bot: true, first_name: "ops" } })));
    expect(await createOpsNotifyProbes(live.fetchImpl).telegram(TG_TOKEN)).toEqual({ ok: true });
    expect(live.calls.map((c) => c.url.replace(TG_TOKEN, "<token>"))).toEqual(["https://api.telegram.org/bot<token>/getMe"]);

    const revoked = recordingFetch(() => new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), { status: 401 }));
    const outcome = await createOpsNotifyProbes(revoked.fetchImpl).telegram(TG_TOKEN);
    expect(outcome).toMatchObject({ ok: false, platformCode: 401 });
    expect(JSON.stringify(outcome)).not.toContain(TG_TOKEN.split(":")[1].slice(0, 8));
  });
});
