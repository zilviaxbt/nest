import { afterEach, describe, expect, it, vi } from "vitest";

import type { IChainClient, ILogger, IMetaRepository } from "../interfaces";
import { META_DEX_LAST_BLOCK, isDexLiveTailBehind, resetLiveLagGateForTests } from "../indexer/dexLivePriority";
import { DiscordWebhookClient, type DiscordWebhookRef } from "../notify/discordWebhookApi";
import { TelegramBotApi } from "../notify/telegramApi";
import type {
  AlertContact,
  AlertContactSuspendReason,
  AlertExternalChannel,
  AlertNotification,
  AlertOutboxItem,
  AlertOutboxKind,
} from "../types";
import {
  AGE_GATE_DROP_REASON,
  AlertOutboxWorker,
  DIGEST_AFTER,
  RATE_LIMIT_BACKOFF_BASE_MS,
  TELEGRAM_BOT_REJECTED_PAUSE_MS,
  TELEGRAM_GLOBAL_PER_SEC,
  type AlertOutboxWorkerDeps,
} from "./AlertOutboxWorker";
import { contactDestinationHash, resolveContactCrypto } from "./contactCrypto";

/**
 * The outbox worker against the REAL notify clients (TelegramBotApi,
 * DiscordWebhookClient) over a scripted fetch, and in-memory repositories
 * that keep the storage contract the Pg tests pin (claim lease, settle only
 * queued rows, suspension drops the queue). What a platform answers decides
 * what happens to the row and the contact; these tables pin that mapping.
 */

const BOT_TOKEN = `123456789:${"A".repeat(35)}`;
const WEBHOOK_ID = "112233445566778899";
const WEBHOOK_TOKEN = `${"w".repeat(30)}_${"Z".repeat(37)}`;
const WEBHOOK_URL = `https://discord.com/api/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`;
const WEBHOOK2_URL = `https://discord.com/api/webhooks/998877665544332211/${"q".repeat(68)}`;
const CHAT_ID = "5550001234567";
const CONTACT_KEY = Buffer.alloc(32, 7).toString("base64");
const OWNER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
const THIRD = "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB";
const T0 = 1_800_000_000_000;
const BASE = "https://nestapp.example";

// ------------------------------- in-memory store -------------------------------

type Row = AlertOutboxItem;

function store() {
  const rows = new Map<number, Row>();
  const contacts = new Map<string, AlertContact>();
  const notifications = new Map<number, AlertNotification>();
  const delivered: Array<{ owner: string; channel: string }> = [];
  let nextId = 0;
  const key = (owner: string, channel: string) => `${channel}:${owner}`;
  const dropQueued = (owner: string, channel: string, reason: string) => {
    for (const r of rows.values()) {
      if (r.owner === owner && r.channel === channel && r.status === "queued") {
        r.status = "dropped";
        r.lastError = reason;
      }
    }
  };
  const deliverable = (c: AlertContact) => c.verified && c.enabled && c.suspendedAt === null;
  const suspendOne = (c: AlertContact, reason: AlertContactSuspendReason, now: number) => {
    c.suspendedAt = now;
    c.suspendReason = reason;
    dropQueued(c.owner, c.channel, `contact suspended: ${reason}`);
  };

  const deps = {
    outbox: {
      hasDue: vi.fn(async (now: number) => [...rows.values()].some((r) => r.status === "queued" && r.nextAttemptAt <= now)),
      claimDue: vi.fn(async (limit: number, now: number) => {
        const due = [...rows.values()]
          .filter((r) => r.status === "queued" && r.nextAttemptAt <= now)
          .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a.id - b.id)
          .slice(0, limit);
        for (const r of due) {
          r.attempts += 1;
          r.nextAttemptAt = now + 60;
        }
        return due.map((r) => ({ ...r })).sort((a, b) => a.id - b.id);
      }),
      markSent: vi.fn(async (id: number, note: string | null = null) => {
        const r = rows.get(id);
        if (!r || r.status !== "queued") return false;
        r.status = "sent";
        r.lastError = note;
        return true;
      }),
      markDropped: vi.fn(async (id: number, lastError: string) => {
        const r = rows.get(id);
        if (!r || r.status !== "queued") return false;
        r.status = "dropped";
        r.lastError = lastError;
        return true;
      }),
      markRetry: vi.fn(async (id: number, nextAttemptAt: number, lastError: string, failed = false) => {
        const r = rows.get(id);
        if (!r || r.status !== "queued") return false;
        r.nextAttemptAt = nextAttemptAt;
        r.lastError = lastError;
        if (failed) r.failures += 1;
        return true;
      }),
    },
    contacts: {
      findActive: vi.fn(async (owner: string, channel: string) => {
        const c = contacts.get(key(owner, channel));
        return c && deliverable(c) ? { ...c } : undefined;
      }),
      suspend: vi.fn(async (owner: string, channel: string, reason: AlertContactSuspendReason, now: number) => {
        const c = contacts.get(key(owner, channel));
        if (!c || c.suspendedAt !== null) return false;
        suspendOne(c, reason, now);
        return true;
      }),
      suspendByDestination: vi.fn(async (hash: string, reason: AlertContactSuspendReason, now: number) => {
        const hit: Array<{ owner: string; channel: AlertExternalChannel }> = [];
        for (const c of contacts.values()) {
          if (c.destinationHash === hash && c.suspendedAt === null) {
            suspendOne(c, reason, now);
            hit.push({ owner: c.owner, channel: c.channel as AlertExternalChannel });
          }
        }
        return hit;
      }),
      recordDelivered: vi.fn(async (owner: string, channel: string) => {
        delivered.push({ owner, channel });
        const c = contacts.get(key(owner, channel));
        if (c) c.failStreak = 0;
        return true;
      }),
      bumpFailStreak: vi.fn(async (owner: string, channel: string, now: number, suspendAfter: number) => {
        const c = contacts.get(key(owner, channel));
        if (!c || c.suspendedAt !== null) return null;
        c.failStreak += 1;
        const suspended = c.failStreak >= suspendAfter;
        if (suspended) suspendOne(c, "unreachable", now);
        return { failStreak: c.failStreak, suspended };
      }),
    },
    notifications: {
      getByIds: vi.fn(async (ids: readonly number[]) =>
        ids.map((id) => notifications.get(id)).filter((n): n is AlertNotification => n !== undefined),
      ),
    },
  };

  return {
    deps,
    rows,
    contacts,
    delivered,
    enqueue(owner: string, channel: AlertExternalChannel, kind: AlertOutboxKind, nowSec: number, notificationId: number | null) {
      nextId += 1;
      rows.set(nextId, {
        id: nextId,
        notificationId,
        owner,
        channel,
        kind,
        status: "queued",
        attempts: 0,
        failures: 0,
        nextAttemptAt: nowSec,
        createdAt: nowSec,
        lastError: null,
      });
      return nextId;
    },
    addNotification(n: AlertNotification) {
      notifications.set(n.id, n);
    },
    putContact(c: AlertContact) {
      contacts.set(key(c.owner, c.channel), c);
    },
    contact(owner: string, channel: string) {
      return contacts.get(key(owner, channel));
    },
  };
}

// ------------------------------- scripted fetch --------------------------------

type Responder = (url: string, init: RequestInit) => Response | Promise<Response>;

function scriptedFetch() {
  const queue: Responder[] = [];
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let delayMs = 0;
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const next = queue.shift();
      if (!next) throw new Error("no scripted response left");
      return await next(url, init ?? {});
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
  return {
    impl,
    calls,
    respond: (...responders: Responder[]) => queue.push(...responders),
    setDelay: (ms: number) => {
      delayMs = ms;
    },
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Responder => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const html = (status: number, headers: Record<string, string> = {}): Responder => () =>
  new Response("<!DOCTYPE html><html><body>error 1015 — you are being rate limited</body></html>", {
    status,
    headers: { "content-type": "text/html", ...headers },
  });
const tgOk = json(200, { ok: true, result: { message_id: 1, chat: { id: 1, type: "private" } } });
const tgErr = (status: number, description: string, parameters?: Record<string, number>) =>
  json(status, { ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) });
const dcOk = (headers: Record<string, string> = {}): Responder => () => new Response(null, { status: 204, headers });
const dcErr = (status: number, code: number, message: string, extra: Record<string, unknown> = {}) =>
  json(status, { code, message, ...extra });

// ----------------------------------- rig ---------------------------------------

function captureLogger() {
  const lines: Array<{ level: string; msg: string; meta?: unknown }> = [];
  const make = (level: string) => (msg: string, meta?: unknown) => lines.push({ level, msg, meta });
  const leaf = { info: make("info"), warn: make("warn"), error: make("error"), debug: make("debug") };
  return { logger: { ...leaf, child: () => leaf } as unknown as ILogger, lines };
}

function contactRow(owner: string, channel: AlertExternalChannel, over: Partial<AlertContact> = {}): AlertContact {
  return {
    owner,
    channel,
    destination: CHAT_ID,
    destinationHash: contactDestinationHash(CHAT_ID),
    verified: true,
    createdAt: 0,
    label: null,
    enabled: true,
    suspendedAt: null,
    suspendReason: null,
    lastDeliveredAt: null,
    failStreak: 0,
    verifyCodeHash: null,
    verifyExpiresAt: null,
    verifyAttempts: 0,
    meta: {},
    ...over,
  };
}

function rig(opts: {
  dryRun?: boolean;
  maxAgeSec?: number;
  perHour?: number;
  suspendAfter?: number;
  discordPerMin?: number;
  served?: AlertExternalChannel[];
  liveTailBehind?: () => Promise<boolean>;
} = {}) {
  const s = store();
  const tgFetch = scriptedFetch();
  const dcFetch = scriptedFetch();
  const { logger, lines } = captureLogger();
  const { crypto } = resolveContactCrypto({ key: CONTACT_KEY });
  let now = T0;
  const gate = vi.fn(opts.liveTailBehind ?? (async () => false));
  const deps: AlertOutboxWorkerDeps = {
    ...s.deps,
    crypto,
    served: opts.served ?? ["TELEGRAM", "DISCORD"],
    telegram: new TelegramBotApi(BOT_TOKEN, { fetchImpl: tgFetch.impl }),
    discord: (ref: DiscordWebhookRef) => new DiscordWebhookClient(ref, { fetchImpl: dcFetch.impl }),
    liveTailBehind: gate,
    config: {
      externalDryRun: opts.dryRun ?? false,
      externalMaxAgeSec: opts.maxAgeSec ?? 600,
      externalPerOwnerPerHour: opts.perHour ?? 60,
      externalSuspendAfterFails: opts.suspendAfter ?? 24,
      discordGlobalPerMin: opts.discordPerMin ?? 300,
      discordUsername: "Nest Alerts",
      discordAvatarUrl: undefined,
      publicBaseUrl: BASE,
    },
    logger,
    nowMs: () => now,
  };
  const worker = new AlertOutboxWorker(deps);
  let nid = 0;

  const linkTelegram = (owner = OWNER, chatId = CHAT_ID) =>
    s.putContact(contactRow(owner, "TELEGRAM", { destination: chatId, destinationHash: contactDestinationHash(chatId) }));
  const linkDiscord = (owner = OWNER, url = WEBHOOK_URL) => {
    const sealed = crypto.encodeDestination(owner, "DISCORD", url);
    s.putContact(contactRow(owner, "DISCORD", { destination: sealed.destination, destinationHash: sealed.destinationHash }));
  };
  /** Queue one fire for `owner` on `channel`, due now. */
  const queueFire = (owner = OWNER, channel: AlertExternalChannel = "TELEGRAM", payload?: Record<string, unknown>) => {
    nid += 1;
    s.addNotification({
      id: nid,
      ruleId: 1,
      owner,
      condition: "TOKEN_VOLUME",
      firedAt: Math.floor(now / 1000),
      blockNumber: 1,
      payload: payload ?? { token: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", value: 72_500, threshold: 50_000, label: "UNI / WETH" },
      read: false,
    });
    return s.enqueue(owner, channel, "fire", Math.floor(now / 1000), nid);
  };

  return {
    ...s,
    worker,
    tgFetch,
    dcFetch,
    lines,
    gate,
    linkTelegram,
    linkDiscord,
    queueFire,
    advance: (ms: number) => {
      now += ms;
    },
    nowSec: () => Math.floor(now / 1000),
    row: (id: number) => s.rows.get(id)!,
  };
}

afterEach(() => {
  resetLiveLagGateForTests();
});

// --------------------------------- telegram ------------------------------------

describe("Telegram classification table", () => {
  it("200: sent, delivery stamped, plain text with previews off and no parse_mode", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "sent", lastError: null });
    expect(r.delivered).toEqual([{ owner: OWNER, channel: "TELEGRAM" }]);
    const body = r.tgFetch.calls[0].body;
    expect(body).toMatchObject({ chat_id: CHAT_ID, link_preview_options: { is_disabled: true } });
    expect(body).not.toHaveProperty("parse_mode");
    expect(body.text).toBe(
      ["Nest alert — UNI / WETH", "24h volume ≥ $50.0K · $72.5K", `${BASE}/token/0x1f9840a85d5af5bf1d1762f925bdaddc4201f984`].join("\n"),
    );
  });

  it("429 with retry_after: the row waits exactly that long, spends no retry budget, and every Telegram send holds", async () => {
    const r = rig();
    r.linkTelegram();
    r.linkTelegram(OTHER, "777");
    const id = r.queueFire();
    r.tgFetch.respond(tgErr(429, "Too Many Requests: retry after 7", { retry_after: 7 }), tgOk, tgOk);
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", failures: 0, nextAttemptAt: r.nowSec() + 7 });
    // Another chat's fire, inside the hold: put back to the end of the hold, not sent.
    const other = r.queueFire(OTHER);
    r.advance(1_000);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(r.row(other).nextAttemptAt).toBe(Math.ceil((T0 + 7_000) / 1000));
    r.advance(6_000);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(3);
    expect([r.row(id).status, r.row(other).status]).toEqual(["sent", "sent"]);
  });

  it("429 without retry_after uses the worker's own curve — never 0 — and doubles", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(tgErr(429, "Too Many Requests"), tgErr(429, "Too Many Requests"));
    await r.worker.tick();
    expect(r.row(id).nextAttemptAt).toBe(Math.ceil((T0 + RATE_LIMIT_BACKOFF_BASE_MS) / 1000));
    r.advance(RATE_LIMIT_BACKOFF_BASE_MS);
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({
      status: "queued",
      failures: 0,
      nextAttemptAt: Math.ceil((T0 + RATE_LIMIT_BACKOFF_BASE_MS * 3) / 1000),
    });
  });

  it("an HTML 429 from the edge (no envelope, no header) is a rate limit on the worker's own curve", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(html(429));
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", failures: 0 });
    expect(r.row(id).nextAttemptAt).toBeGreaterThan(r.nowSec());
    expect(r.contact(OWNER, "TELEGRAM")?.suspendedAt).toBeNull();
  });

  it("403 bot blocked: suspends EVERY wallet behind that chat as blocked and purges their queues", async () => {
    const r = rig();
    r.linkTelegram(OWNER);
    r.linkTelegram(OTHER); // same chat, second wallet
    const id = r.queueFire(OWNER);
    const otherQueued = r.queueFire(OTHER);
    r.advance(0);
    r.tgFetch.respond(tgErr(403, "Forbidden: bot was blocked by the user"));
    // Only OWNER's row is sent this tick; OTHER's is a different destination
    // and also goes, so script a second answer for it.
    r.tgFetch.respond(tgErr(403, "Forbidden: bot was blocked by the user"));
    await r.worker.tick();
    expect(r.contact(OWNER, "TELEGRAM")).toMatchObject({ suspendReason: "blocked" });
    expect(r.contact(OTHER, "TELEGRAM")).toMatchObject({ suspendReason: "blocked" });
    expect(r.row(id).status).toBe("dropped");
    expect(r.row(otherQueued).status).toBe("dropped");
    expect(r.worker.stats().suspended).toBe(2);
  });

  it("400 chat not found: suspended as revoked", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(tgErr(400, "Bad Request: chat not found"));
    await r.worker.tick();
    expect(r.contact(OWNER, "TELEGRAM")).toMatchObject({ suspendReason: "revoked" });
    expect(r.row(id).status).toBe("dropped");
  });

  it("400 for anything else is OUR bug: dropped and logged, the contact untouched", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(tgErr(400, "Bad Request: message is too long"));
    await r.worker.tick();
    expect(r.row(id).status).toBe("dropped");
    expect(r.row(id).lastError).toContain("rejected");
    expect(r.contact(OWNER, "TELEGRAM")).toMatchObject({ suspendedAt: null, failStreak: 0 });
    expect(r.lines.some((l) => l.level === "warn" && l.msg.includes("rejected our request"))).toBe(true);
  });

  it("5xx: retries after 1 s, 4 s, 16 s, then drops and bumps the fail streak", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    for (let i = 0; i < 4; i += 1) r.tgFetch.respond(json(502, { ok: false, error_code: 502, description: "Bad Gateway" }));
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", failures: 1, nextAttemptAt: r.nowSec() + 1 });
    r.advance(1_000);
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", failures: 2, nextAttemptAt: r.nowSec() + 4 });
    r.advance(4_000);
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", failures: 3, nextAttemptAt: r.nowSec() + 16 });
    r.advance(16_000);
    await r.worker.tick();
    expect(r.row(id).status).toBe("dropped");
    expect(r.row(id).lastError).toContain("gave up after 4 attempts");
    expect(r.contact(OWNER, "TELEGRAM")).toMatchObject({ failStreak: 1, suspendedAt: null });
    expect(r.tgFetch.calls).toHaveLength(4);
  });

  it("an HTML 403 edge page is transient — retried, never a suspension", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(html(403));
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", failures: 1 });
    expect(r.contact(OWNER, "TELEGRAM")?.suspendedAt).toBeNull();
  });

  it("401 from the Bot API is the BOT's token: dropped, Telegram paused, no contact suspended", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(tgErr(401, "Unauthorized"));
    await r.worker.tick();
    expect(r.row(id).status).toBe("dropped");
    expect(r.contact(OWNER, "TELEGRAM")?.suspendedAt).toBeNull();
    expect(r.lines.some((l) => l.level === "error" && l.msg.includes("bot's own token"))).toBe(true);
    const next = r.queueFire();
    r.advance(5_000);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(r.row(next).nextAttemptAt).toBe(Math.ceil((T0 + TELEGRAM_BOT_REJECTED_PAUSE_MS) / 1000));
  });
});

// --------------------------------- discord -------------------------------------

describe("Discord classification table", () => {
  it("204: sent; mentions off, embeds suppressed, the sender name set, markdown escaped", async () => {
    const r = rig();
    r.linkDiscord();
    const id = r.queueFire(OWNER, "DISCORD", {
      token: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
      value: 72_500,
      threshold: 50_000,
      label: "my_pair",
    });
    r.dcFetch.respond(dcOk());
    await r.worker.tick();
    expect(r.row(id).status).toBe("sent");
    const { url, body } = r.dcFetch.calls[0];
    expect(url).toBe(WEBHOOK_URL);
    expect(body).toMatchObject({ allowed_mentions: { parse: [] }, flags: 4, username: "Nest Alerts" });
    expect(String(body.content).split("\n")[0]).toBe("Nest alert — my\\_pair");
    expect(body).not.toHaveProperty("embeds");
  });

  const terminal: Array<[number, number, string]> = [
    [401, 50027, "Invalid Webhook Token"],
    [404, 10015, "Unknown Webhook"],
    [403, 50013, "Missing Permissions"],
  ];
  for (const [status, code, message] of terminal) {
    it(`${status}/${code}: the webhook is dead — suspended as revoked, its queue purged`, async () => {
      const r = rig();
      r.linkDiscord();
      const id = r.queueFire(OWNER, "DISCORD");
      const queuedBehind = r.queueFire(OWNER, "DISCORD");
      r.dcFetch.respond(dcErr(status, code, message));
      await r.worker.tick();
      expect(r.contact(OWNER, "DISCORD")).toMatchObject({ suspendReason: "revoked" });
      expect(r.row(id).status).toBe("dropped");
      expect(r.row(queuedBehind).status).toBe("dropped");
    });
  }

  it("400 with a JSON code is our request refused: dropped, the webhook not penalised", async () => {
    const r = rig();
    r.linkDiscord();
    const id = r.queueFire(OWNER, "DISCORD");
    r.dcFetch.respond(dcErr(400, 50035, "Invalid Form Body"));
    await r.worker.tick();
    expect(r.row(id).status).toBe("dropped");
    expect(r.contact(OWNER, "DISCORD")).toMatchObject({ suspendedAt: null, failStreak: 0 });
  });

  it("429 global: every Discord send pauses for retry_after (float seconds)", async () => {
    const r = rig();
    r.linkDiscord(OWNER, WEBHOOK_URL);
    r.linkDiscord(OTHER, WEBHOOK2_URL);
    const a = r.queueFire(OWNER, "DISCORD");
    r.dcFetch.respond(dcErr(429, 0, "You are being rate limited.", { retry_after: 1.5, global: true }));
    await r.worker.tick();
    expect(r.row(a)).toMatchObject({ status: "queued", failures: 0, nextAttemptAt: Math.ceil((T0 + 1_500) / 1000) });
    const b = r.queueFire(OTHER, "DISCORD");
    await r.worker.tick();
    expect(r.dcFetch.calls).toHaveLength(1);
    expect(r.row(b).nextAttemptAt).toBe(Math.ceil((T0 + 1_500) / 1000));
  });

  it("429 on one webhook holds that webhook only", async () => {
    const r = rig();
    r.linkDiscord(OWNER, WEBHOOK_URL);
    r.linkDiscord(OTHER, WEBHOOK2_URL);
    const a = r.queueFire(OWNER, "DISCORD");
    const b = r.queueFire(OTHER, "DISCORD");
    r.dcFetch.respond((url) =>
      url.includes(WEBHOOK_ID)
        ? new Response(JSON.stringify({ message: "rate limited", retry_after: 3.25, global: false }), { status: 429 })
        : new Response(null, { status: 204 }),
    );
    r.dcFetch.respond((url) =>
      url.includes(WEBHOOK_ID)
        ? new Response(JSON.stringify({ message: "rate limited", retry_after: 3.25, global: false }), { status: 429 })
        : new Response(null, { status: 204 }),
    );
    await r.worker.tick();
    expect(r.row(a)).toMatchObject({ status: "queued", nextAttemptAt: Math.ceil((T0 + 3_250) / 1000) });
    expect(r.row(b).status).toBe("sent");
  });

  it("an HTML 429 (Cloudflare 1015) and an HTML 403 edge page never suspend", async () => {
    const r = rig();
    r.linkDiscord();
    const a = r.queueFire(OWNER, "DISCORD");
    r.dcFetch.respond(html(429));
    await r.worker.tick();
    expect(r.row(a)).toMatchObject({ status: "queued", failures: 0 });
    expect(r.row(a).nextAttemptAt).toBe(Math.ceil((T0 + RATE_LIMIT_BACKOFF_BASE_MS) / 1000));

    r.advance(RATE_LIMIT_BACKOFF_BASE_MS);
    r.dcFetch.respond(html(403));
    await r.worker.tick();
    expect(r.row(a)).toMatchObject({ status: "queued", failures: 1 });
    expect(r.contact(OWNER, "DISCORD")?.suspendedAt).toBeNull();
  });

  it("5xx is transient", async () => {
    const r = rig();
    r.linkDiscord();
    const a = r.queueFire(OWNER, "DISCORD");
    r.dcFetch.respond(json(503, { message: "upstream" }));
    await r.worker.tick();
    expect(r.row(a)).toMatchObject({ status: "queued", failures: 1, nextAttemptAt: r.nowSec() + 1 });
  });

  it("X-RateLimit-Remaining 0 holds the webhook for Reset-After before its next send", async () => {
    const r = rig();
    r.linkDiscord();
    r.queueFire(OWNER, "DISCORD");
    r.dcFetch.respond(dcOk({ "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "5.5" }));
    await r.worker.tick();
    const next = r.queueFire(OWNER, "DISCORD");
    r.advance(3_000); // past the 2 s pacing, inside Reset-After
    await r.worker.tick();
    expect(r.dcFetch.calls).toHaveLength(1);
    expect(r.row(next).nextAttemptAt).toBe(Math.ceil((T0 + 5_500) / 1000));
  });
});

// ------------------------------------ rails ------------------------------------

describe("per-destination buckets and global rails", () => {
  it("Telegram: one message per chat per second — the second fire waits for the next slot", async () => {
    const r = rig();
    r.linkTelegram();
    const a = r.queueFire();
    const b = r.queueFire();
    r.tgFetch.respond(tgOk, tgOk);
    await r.worker.tick();
    expect(r.row(a).status).toBe("sent");
    expect(r.row(b)).toMatchObject({ status: "queued", failures: 0, nextAttemptAt: r.nowSec() + 1 });
    r.advance(1_000);
    await r.worker.tick();
    expect(r.row(b).status).toBe("sent");
  });

  it("the bucket is the destination's: two wallets linked to one chat share its 1/s", async () => {
    const r = rig();
    r.linkTelegram(OWNER);
    r.linkTelegram(OTHER); // the same chat
    const a = r.queueFire(OWNER);
    const b = r.queueFire(OTHER);
    r.tgFetch.respond(tgOk, tgOk);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(r.row(a).status).toBe("sent");
    expect(r.row(b)).toMatchObject({ status: "queued", nextAttemptAt: r.nowSec() + 1 });
  });

  it("Discord: one message per webhook per 2 s", async () => {
    const r = rig();
    r.linkDiscord();
    r.queueFire(OWNER, "DISCORD");
    const b = r.queueFire(OWNER, "DISCORD");
    r.dcFetch.respond(dcOk(), dcOk());
    await r.worker.tick();
    expect(r.row(b).nextAttemptAt).toBe(r.nowSec() + 2);
    r.advance(1_000);
    await r.worker.tick();
    expect(r.dcFetch.calls).toHaveLength(1);
    r.advance(1_000);
    await r.worker.tick();
    expect(r.dcFetch.calls).toHaveLength(2);
  });

  it(`Telegram: at most ${TELEGRAM_GLOBAL_PER_SEC}/s for the bot across chats`, async () => {
    const r = rig();
    const ids: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const owner = `0x${String(i).padStart(40, "0")}`;
      r.linkTelegram(owner, String(1000 + i));
      ids.push(r.queueFire(owner));
      r.tgFetch.respond(tgOk);
    }
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(TELEGRAM_GLOBAL_PER_SEC);
    expect(ids.filter((id) => r.row(id).status === "queued")).toHaveLength(30 - TELEGRAM_GLOBAL_PER_SEC);
    r.advance(1_000);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(30);
  });

  it("Discord: never more than 4 in flight, and ALERTS_DISCORD_GLOBAL_PER_MIN box-wide", async () => {
    const r = rig({ discordPerMin: 6 });
    const ids: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      // Eight wallets (all-lowercase hex is a valid address to seal against), eight webhooks.
      const wallet = `0x${(i + 1).toString(16).padStart(40, "0")}`;
      const url = `https://discord.com/api/webhooks/1${String(i).padStart(17, "0")}/${String.fromCharCode(97 + i).repeat(68)}`;
      r.linkDiscord(wallet, url);
      ids.push(r.queueFire(wallet, "DISCORD"));
      r.dcFetch.respond(dcOk());
    }
    r.dcFetch.setDelay(5);
    await r.worker.tick();
    expect(r.dcFetch.maxInFlight).toBeLessThanOrEqual(4);
    expect(r.dcFetch.calls).toHaveLength(6);
    expect(ids.filter((id) => r.row(id).status === "queued")).toHaveLength(2);
    r.advance(30_000);
    await r.worker.tick();
    expect(r.dcFetch.calls).toHaveLength(6); // the minute has not rolled
    r.advance(30_000);
    await r.worker.tick();
    expect(r.dcFetch.calls).toHaveLength(8);
  });
});

describe("per-wallet hourly cap, with the fold", () => {
  it("over the cap a fire is dropped, and the count rides the destination's next message", async () => {
    const r = rig({ perHour: 1 });
    r.linkTelegram();
    const first = r.queueFire();
    r.tgFetch.respond(tgOk, tgOk);
    await r.worker.tick();
    expect(r.row(first).status).toBe("sent");

    r.advance(2_000);
    const capped = r.queueFire();
    const capped2 = r.queueFire();
    await r.worker.tick();
    expect(r.row(capped)).toMatchObject({ status: "dropped", lastError: "per-wallet hourly cap" });
    expect(r.row(capped2).status).toBe("dropped");
    expect(r.worker.stats().capped).toBe(2);
    expect(r.tgFetch.calls).toHaveLength(1);

    r.advance(3_600_000);
    const later = r.queueFire();
    await r.worker.tick();
    expect(r.row(later).status).toBe("sent");
    expect(String(r.tgFetch.calls[1].body.text).split("\n").at(-1)).toBe("+2 suppressed");
  });

  it("test sends are not capped (their route rate-limits them)", async () => {
    const r = rig({ perHour: 1 });
    r.linkTelegram();
    r.queueFire();
    r.tgFetch.respond(tgOk, tgOk);
    await r.worker.tick();
    r.advance(2_000);
    const test = r.enqueue(OWNER, "TELEGRAM", "test", r.nowSec(), null);
    await r.worker.tick();
    expect(r.row(test).status).toBe("sent");
    expect(String(r.tgFetch.calls[1].body.text)).toContain("Nest alert — test");
  });
});

describe("digest", () => {
  it(`more than ${DIGEST_AFTER} fires queued for one destination become ONE message`, async () => {
    const r = rig();
    r.linkTelegram();
    const ids = Array.from({ length: 7 }, () => r.queueFire());
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(r.tgFetch.calls[0].body.text).toBe(`7 alerts fired in the last minute — open Nest\n${BASE}/notifications`);
    expect(ids.every((id) => r.row(id).status === "sent")).toBe(true);
    expect(r.worker.stats()).toMatchObject({ sent: 1, digests: 1 });
  });

  it(`exactly ${DIGEST_AFTER} is not a digest: they go one per slot`, async () => {
    const r = rig();
    r.linkTelegram();
    Array.from({ length: DIGEST_AFTER }, () => r.queueFire());
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(String(r.tgFetch.calls[0].body.text)).toMatch(/^Nest alert — /);
  });
});

describe("suspend at N transient failures", () => {
  it("the Nth dropped message suspends the contact as unreachable", async () => {
    const r = rig({ suspendAfter: 2 });
    r.linkTelegram();
    for (const _ of [1, 2]) {
      const id = r.queueFire();
      for (let i = 0; i < 4; i += 1) {
        r.tgFetch.respond(json(500, { ok: false, error_code: 500, description: "Internal Server Error" }));
      }
      for (const wait of [0, 1_000, 4_000, 16_000]) {
        r.advance(wait);
        await r.worker.tick();
      }
      expect(r.row(id).status).toBe("dropped");
      r.advance(1_000);
    }
    expect(r.contact(OWNER, "TELEGRAM")).toMatchObject({ suspendReason: "unreachable", failStreak: 2 });
    expect(r.lines.some((l) => l.msg.includes("unreachable"))).toBe(true);
  });
});

describe("dry run", () => {
  it("renders, logs and marks sent with a note — and never sends or stamps delivery", async () => {
    const r = rig({ dryRun: true });
    r.linkTelegram();
    r.linkDiscord();
    const tg = r.queueFire(OWNER, "TELEGRAM");
    const dc = r.queueFire(OWNER, "DISCORD");
    await r.worker.tick();
    expect(r.tgFetch.calls).toHaveLength(0);
    expect(r.dcFetch.calls).toHaveLength(0);
    expect(r.row(tg)).toMatchObject({ status: "sent", lastError: "dry run — not sent" });
    expect(r.row(dc)).toMatchObject({ status: "sent", lastError: "dry run — not sent" });
    expect(r.delivered).toEqual([]);
    const logged = r.lines.filter((l) => l.msg.startsWith("Dry run"));
    expect(logged).toHaveLength(2);
    expect((logged[0].meta as { text: string }).text).toContain("Nest alert — UNI / WETH");
  });

  it("still runs the rails: pacing and the cap apply in a dry run", async () => {
    const r = rig({ dryRun: true, perHour: 1 });
    r.linkTelegram();
    const a = r.queueFire();
    const b = r.queueFire();
    await r.worker.tick();
    expect(r.row(a).status).toBe("sent");
    expect(r.row(b)).toMatchObject({ status: "queued", nextAttemptAt: r.nowSec() + 1 });
    r.advance(1_000);
    await r.worker.tick();
    expect(r.row(b)).toMatchObject({ status: "dropped", lastError: "per-wallet hourly cap" });
  });
});

describe("the DEX live-lag gate", () => {
  it("an idle outbox costs one read: no gate probe, no claim", async () => {
    const r = rig();
    await r.worker.tick();
    expect(r.deps.outbox.hasDue).toHaveBeenCalledTimes(1);
    expect(r.gate).not.toHaveBeenCalled();
    expect(r.deps.outbox.claimDue).not.toHaveBeenCalled();
  });

  it("a behind tail means no claim this tick; the row waits untouched", async () => {
    let behind = true;
    const r = rig({ liveTailBehind: async () => behind });
    r.linkTelegram();
    const id = r.queueFire();
    await r.worker.tick();
    expect(r.deps.outbox.claimDue).not.toHaveBeenCalled();
    expect(r.row(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(r.worker.stats().yielded).toBe(1);
    behind = false;
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.row(id).status).toBe("sent");
    expect(r.lines.filter((l) => l.msg.startsWith("paused"))).toHaveLength(1);
    expect(r.lines.filter((l) => l.msg.startsWith("resumed"))).toHaveLength(1);
  });

  it("a probe that throws counts as behind", async () => {
    const r = rig({
      liveTailBehind: async () => {
        throw new Error("rpc down");
      },
    });
    r.linkTelegram();
    r.queueFire();
    await r.worker.tick();
    expect(r.deps.outbox.claimDue).not.toHaveBeenCalled();
  });

  it("wired to dexLivePriority's sticky gate: pauses above 500 behind, resumes only at ≤350", async () => {
    let head = 10_000;
    const client = { getBlockNumber: async () => head } as unknown as IChainClient;
    const meta = { getNumber: (key: string) => (key === META_DEX_LAST_BLOCK ? 9_000 : undefined) } as unknown as IMetaRepository;
    const r = rig({ liveTailBehind: () => isDexLiveTailBehind(client, meta) });
    r.linkTelegram();
    const id = r.queueFire();
    await r.worker.tick(); // lag 1000
    expect(r.deps.outbox.claimDue).not.toHaveBeenCalled();
    head = 9_400; // lag 400: under the yield line, above the resume line — still held
    await r.worker.tick();
    expect(r.deps.outbox.claimDue).not.toHaveBeenCalled();
    head = 9_300; // lag 300: released
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.row(id).status).toBe("sent");
  });
});

describe("the age gate at send", () => {
  it("a fire held behind the DEX gate for 2 h is dropped when the gate opens — never sent late", async () => {
    let behind = true;
    const r = rig({ liveTailBehind: async () => behind });
    r.linkTelegram();
    const id = r.queueFire();
    for (let i = 0; i < 5; i += 1) {
      await r.worker.tick();
      r.advance(1_000);
    }
    expect(r.row(id)).toMatchObject({ status: "queued", attempts: 0 });
    r.advance(2 * 3_600_000);
    behind = false;
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "dropped", lastError: AGE_GATE_DROP_REASON });
    expect(r.tgFetch.calls).toHaveLength(0);
    expect(r.worker.stats()).toMatchObject({ sent: 0, dropped: 1, ageGated: 1 });
    // No contact read for a row that is only being dropped, and nobody penalised.
    expect(r.deps.contacts.findActive).not.toHaveBeenCalled();
    expect(r.contact(OWNER, "TELEGRAM")).toMatchObject({ suspendedAt: null, failStreak: 0 });
    expect(r.delivered).toEqual([]);
    const line = r.lines.find((l) => l.msg.startsWith("Queued fires aged past the external age gate"));
    expect(line?.meta).toMatchObject({ dropped: 1, totalDropped: 1, maxAgeSec: 600 });
    expect((line?.meta as { oldestAgeSec: number }).oldestAgeSec).toBeGreaterThan(7_200);
  });

  it("measured from the fire's chain time: exactly the max age is sent, one second more is dropped", async () => {
    const r = rig({ maxAgeSec: 600 });
    r.linkTelegram();
    r.linkTelegram(OTHER, "777");
    const older = r.queueFire(OWNER);
    r.advance(1_000);
    const atLimit = r.queueFire(OTHER);
    r.advance(600_000);
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.row(older)).toMatchObject({ status: "dropped", lastError: AGE_GATE_DROP_REASON });
    expect(r.row(atLimit).status).toBe("sent");
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(r.tgFetch.calls[0].body.chat_id).toBe("777");
  });

  it("a fire left queued by a flag rollback is dropped when delivery comes back days later; a fresh one still goes", async () => {
    const r = rig();
    r.linkTelegram();
    const stranded = r.queueFire();
    r.advance(3 * 86_400_000);
    const fresh = r.queueFire();
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(r.row(stranded)).toMatchObject({ status: "dropped", lastError: AGE_GATE_DROP_REASON });
    expect(r.row(fresh).status).toBe("sent");
    expect(r.tgFetch.calls).toHaveLength(1);
  });

  it("aged fires never count toward a digest: 3 aged + 6 fresh is a digest of 6", async () => {
    const r = rig();
    r.linkTelegram();
    const aged = Array.from({ length: 3 }, () => r.queueFire());
    r.advance(601_000);
    const fresh = Array.from({ length: 6 }, () => r.queueFire());
    r.tgFetch.respond(tgOk);
    await r.worker.tick();
    expect(aged.every((id) => r.row(id).status === "dropped" && r.row(id).lastError === AGE_GATE_DROP_REASON)).toBe(true);
    expect(fresh.every((id) => r.row(id).status === "sent")).toBe(true);
    expect(r.tgFetch.calls).toHaveLength(1);
    expect(String(r.tgFetch.calls[0].body.text)).toMatch(/^6 alerts fired/);
    expect(r.worker.stats()).toMatchObject({ digests: 1, ageGated: 3 });
  });

  it("a fire a 429 hold keeps past the max age is dropped when the hold ends", async () => {
    const r = rig();
    r.linkTelegram();
    const id = r.queueFire();
    r.tgFetch.respond(tgErr(429, "Too Many Requests: retry after 700", { retry_after: 700 }));
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "queued", nextAttemptAt: r.nowSec() + 700 });
    r.advance(700_000);
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "dropped", lastError: AGE_GATE_DROP_REASON });
    expect(r.tgFetch.calls).toHaveLength(1);
  });
});

describe("row handling", () => {
  it("drops rows nobody can send: no contact, a vanished notification, an unserved channel, a verify row", async () => {
    const r = rig({ served: ["TELEGRAM"] });
    const noContact = r.queueFire(OTHER);
    r.linkTelegram();
    const gone = r.enqueue(OWNER, "TELEGRAM", "fire", r.nowSec(), 999);
    r.linkDiscord();
    const unserved = r.queueFire(OWNER, "DISCORD");
    const verify = r.enqueue(THIRD, "TELEGRAM", "verify", r.nowSec(), null);
    r.linkTelegram(THIRD, "31337");
    await r.worker.tick();
    expect(r.row(noContact)).toMatchObject({ status: "dropped", lastError: "no deliverable contact" });
    expect(r.row(gone)).toMatchObject({ status: "dropped", lastError: "notification no longer exists" });
    expect(r.row(unserved)).toMatchObject({ status: "dropped", lastError: "DISCORD is not served by this process" });
    expect(r.row(verify).status).toBe("dropped");
    expect(r.tgFetch.calls).toHaveLength(0);
  });

  it("a stored webhook that will not open (key rotated away) is dropped, the contact left alone", async () => {
    const r = rig();
    const other = resolveContactCrypto({ key: Buffer.alloc(32, 9).toString("base64") }).crypto;
    const sealed = other.encodeDestination(OWNER, "DISCORD", WEBHOOK_URL);
    r.putContact(contactRow(OWNER, "DISCORD", { destination: sealed.destination, destinationHash: sealed.destinationHash }));
    const id = r.queueFire(OWNER, "DISCORD");
    await r.worker.tick();
    expect(r.row(id)).toMatchObject({ status: "dropped", lastError: "stored destination did not open (unseal_failed)" });
    expect(r.contact(OWNER, "DISCORD")?.suspendedAt).toBeNull();
    expect(r.dcFetch.calls).toHaveLength(0);
  });

  it("never writes a bot token, a webhook URL or a chat id into a log line or a stored error", async () => {
    const r = rig();
    r.linkTelegram();
    r.linkDiscord();
    r.queueFire(OWNER, "TELEGRAM");
    r.queueFire(OWNER, "DISCORD");
    r.tgFetch.respond(() => {
      throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${BOT_TOKEN}/sendMessage chat ${CHAT_ID}`);
    });
    r.dcFetch.respond(() => {
      throw new Error(`fetch failed for ${WEBHOOK_URL}`);
    });
    await r.worker.tick();
    const errors = () => [...r.rows.values()].map((row) => row.lastError);
    expect(errors().every((e) => e?.startsWith("transient: "))).toBe(true);
    const clean = (haystack: string) => {
      expect(haystack).not.toContain(BOT_TOKEN.split(":")[1]);
      expect(haystack).not.toContain(WEBHOOK_TOKEN);
      expect(haystack).not.toContain(CHAT_ID);
    };
    clean(JSON.stringify([r.lines, errors()]));

    // Logged failures too: a rejected send and a suspension both log their detail.
    r.advance(2_000);
    r.tgFetch.respond(json(400, { ok: false, error_code: 400, description: `Bad Request: chat ${CHAT_ID} message is too long` }));
    r.dcFetch.respond(dcErr(404, 10015, `Unknown Webhook ${WEBHOOK_URL}`));
    await r.worker.tick();
    expect(r.lines.some((l) => l.level === "warn")).toBe(true);
    clean(JSON.stringify([r.lines, errors()]));
  });

  it("start() arms an unref'd 1 s timer and stop() clears it", async () => {
    vi.useFakeTimers();
    try {
      const r = rig();
      await r.worker.start();
      expect(r.deps.outbox.hasDue).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(r.deps.outbox.hasDue).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(r.deps.outbox.hasDue).toHaveBeenCalledTimes(2);
      await r.worker.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(r.deps.outbox.hasDue).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
