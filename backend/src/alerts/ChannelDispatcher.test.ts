import { describe, expect, it, vi } from "vitest";

import type { ILogger } from "../interfaces";
import type {
  AlertChannel,
  AlertContact,
  AlertExternalChannel,
  AlertNotification,
  AlertRule,
  AlertsConfig,
  NewAlertOutboxItem,
} from "../types";
import {
  CONTACT_MEMO_TTL_MS,
  ChannelDispatcher,
  DiscordChannel,
  EmailChannel,
  InboxChannel,
  SmsChannel,
  TelegramChannel,
  isStaleForExternal,
  type DeliveryResult,
  type NotificationChannel,
} from "./channels";

/**
 * The contact-driven dispatcher (owner ruling U5): with an external channel
 * registered, every deliverable contact of an available channel receives
 * every fire of its owner, through ONE contact lookup per evaluator pass and
 * an enqueue-only channel. Without one — both flags off — it is exactly the
 * dispatcher it was.
 */

const OWNER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
const NOW_SEC = 1_800_000_000;

function quietLogger() {
  const info = vi.fn();
  const warn = vi.fn();
  const leaf = { info, warn, error: vi.fn(), debug: vi.fn() };
  return { logger: { ...leaf, child: () => leaf } as unknown as ILogger, info, warn };
}

function rule(channels: string[], over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 1,
    owner: OWNER,
    targetType: "TOKEN",
    target: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
    condition: "TOKEN_VOLUME",
    params: { minUsd: 1 },
    label: null,
    channels: channels as AlertChannel[],
    enabled: true,
    oneShot: false,
    cooldownSec: 60,
    createdAt: 0,
    updatedAt: 0,
    createdBlock: 0,
    lastFiredAt: null,
    fireCount: 0,
    ...over,
  };
}

let nextId = 0;
function fire(over: Partial<AlertNotification> = {}): AlertNotification {
  nextId += 1;
  return {
    id: nextId,
    ruleId: 1,
    owner: OWNER,
    condition: "TOKEN_VOLUME",
    firedAt: NOW_SEC - 5,
    blockNumber: 1,
    payload: { value: 2, threshold: 1 },
    read: false,
    ...over,
  };
}

function contact(channel: AlertExternalChannel, over: Partial<AlertContact> = {}): AlertContact {
  return {
    owner: OWNER,
    channel,
    destination: channel === "TELEGRAM" ? "123456789" : "enc:v1:sealed",
    destinationHash: `${channel}-hash`,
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

const CONFIG = {
  emailEnabled: false,
  emailProviderUrl: undefined,
  emailProviderKey: undefined,
  smsEnabled: false,
  smsProviderUrl: undefined,
  smsProviderKey: undefined,
  externalMaxAgeSec: 600,
} as unknown as AlertsConfig;

interface Rig {
  dispatcher: ChannelDispatcher;
  enqueued: NewAlertOutboxItem[];
  lookups: string[][];
  setContacts: (rows: AlertContact[]) => void;
  setNow: (sec: number) => void;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
}

/** A dispatcher over the real channel classes with a recording outbox and contacts repo. */
function rig(opts: { register?: AlertExternalChannel[]; contacts?: AlertContact[]; withExternal?: boolean } = {}): Rig {
  const { logger, info, warn } = quietLogger();
  const enqueued: NewAlertOutboxItem[] = [];
  const lookups: string[][] = [];
  let rows = opts.contacts ?? [];
  let now = NOW_SEC * 1000;
  const outbox = {
    enqueue: async (item: NewAlertOutboxItem) => {
      enqueued.push(item);
      return enqueued.length;
    },
  };
  const register = opts.register ?? ["TELEGRAM", "DISCORD"];
  const channels: NotificationChannel[] = [
    new InboxChannel(),
    new EmailChannel(CONFIG, logger),
    new SmsChannel(CONFIG, logger),
    ...(register.includes("TELEGRAM") ? [new TelegramChannel(outbox, CONFIG, () => now)] : []),
    ...(register.includes("DISCORD") ? [new DiscordChannel(outbox, CONFIG, () => now)] : []),
  ];
  const dispatcher = new ChannelDispatcher(
    channels,
    logger,
    opts.withExternal === false
      ? undefined
      : {
          // The fake returns every row it holds, deliverable or not: the
          // in-memory predicate must hold on its own.
          contacts: {
            listActiveByOwners: async (owners: readonly string[]) => {
              lookups.push([...owners]);
              return rows.filter((r) => owners.includes(r.owner));
            },
          },
          maxAgeSec: 600,
          nowMs: () => now,
        },
  );
  return {
    dispatcher,
    enqueued,
    lookups,
    setContacts: (next) => {
      rows = next;
    },
    setNow: (sec) => {
      now = sec * 1000;
    },
    info,
    warn,
  };
}

/** One fire through dispatch + the pass-end flush; returns the channels that got an outbox row. */
async function deliverOnce(r: Rig, theRule: AlertRule, notification = fire()): Promise<string[]> {
  await r.dispatcher.dispatch(notification, theRule);
  await r.dispatcher.flush();
  return r.enqueued.map((e) => e.channel).sort();
}

// ------------------------------------------------------------------------------

describe("effective channels — the contact-driven matrix", () => {
  const cases: Array<{
    name: string;
    channels: string[];
    contacts: AlertContact[];
    register?: AlertExternalChannel[];
    expected: string[];
  }> = [
    {
      name: "{INBOX}: every deliverable contact on a registered channel",
      channels: ["INBOX"],
      contacts: [contact("TELEGRAM"), contact("DISCORD")],
      expected: ["DISCORD", "TELEGRAM"],
    },
    {
      name: "{INBOX}: an unverified contact (pending Discord code) receives nothing",
      channels: ["INBOX"],
      contacts: [contact("TELEGRAM"), contact("DISCORD", { verified: false })],
      expected: ["TELEGRAM"],
    },
    {
      name: "{INBOX}: a contact switched off (or /stop) receives nothing",
      channels: ["INBOX"],
      contacts: [contact("TELEGRAM", { enabled: false }), contact("DISCORD")],
      expected: ["DISCORD"],
    },
    {
      name: "{INBOX}: a suspended contact receives nothing",
      channels: ["INBOX"],
      contacts: [
        contact("TELEGRAM", { suspendedAt: 5, suspendReason: "blocked" }),
        contact("DISCORD", { suspendedAt: 5, suspendReason: "revoked" }),
      ],
      expected: [],
    },
    {
      name: "{INBOX}: a channel whose flag is off here (not registered) receives nothing",
      channels: ["INBOX"],
      contacts: [contact("TELEGRAM"), contact("DISCORD")],
      register: ["TELEGRAM"],
      expected: ["TELEGRAM"],
    },
    {
      name: "explicit {INBOX, TELEGRAM}: only the named channel, intersected with the contacts",
      channels: ["INBOX", "TELEGRAM"],
      contacts: [contact("TELEGRAM"), contact("DISCORD")],
      expected: ["TELEGRAM"],
    },
    {
      name: "explicit {INBOX, DISCORD}: the named channel's contact is suspended ⇒ nothing",
      channels: ["INBOX", "DISCORD"],
      contacts: [contact("TELEGRAM"), contact("DISCORD", { suspendedAt: 1, suspendReason: "unreachable" })],
      expected: [],
    },
    {
      name: "explicit {INBOX, DISCORD}: the named channel is off here ⇒ nothing",
      channels: ["INBOX", "DISCORD"],
      contacts: [contact("TELEGRAM"), contact("DISCORD")],
      register: ["TELEGRAM"],
      expected: [],
    },
    {
      name: "explicit {INBOX, TELEGRAM}: the named channel has no contact ⇒ nothing",
      channels: ["INBOX", "TELEGRAM"],
      contacts: [contact("DISCORD")],
      expected: [],
    },
    {
      name: "{INBOX, NONE} (reserved v1.1 value) is inbox-only",
      channels: ["INBOX", "NONE"],
      contacts: [contact("TELEGRAM"), contact("DISCORD")],
      expected: [],
    },
    {
      name: "an EMAIL stub on the rule does not make the list explicit",
      channels: ["INBOX", "EMAIL"],
      contacts: [contact("TELEGRAM")],
      expected: ["TELEGRAM"],
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const r = rig({ contacts: c.contacts, ...(c.register ? { register: c.register } : {}) });
      expect(await deliverOnce(r, rule(c.channels))).toEqual(c.expected);
    });
  }

  it("each queued row is a 'fire' for that notification, owner and channel, due now", async () => {
    const r = rig({ contacts: [contact("TELEGRAM")] });
    const n = fire();
    await deliverOnce(r, rule(["INBOX"]), n);
    expect(r.enqueued).toEqual([{ notificationId: n.id, owner: OWNER, channel: "TELEGRAM", kind: "fire", now: NOW_SEC }]);
  });

  it("another wallet's contacts are never used for this wallet's fire", async () => {
    const r = rig({ contacts: [contact("TELEGRAM", { owner: OTHER })] });
    expect(await deliverOnce(r, rule(["INBOX"]))).toEqual([]);
  });
});

describe("the fire path stays enqueue-free", () => {
  it("dispatch() touches neither the contacts repo nor the outbox; flush() does", async () => {
    const r = rig({ contacts: [contact("TELEGRAM")] });
    const results = await r.dispatcher.dispatch(fire(), rule(["INBOX"]));
    expect(results).toEqual([]);
    expect(r.lookups).toEqual([]);
    expect(r.enqueued).toEqual([]);
    const flushed = await r.dispatcher.flush();
    expect(flushed).toEqual([{ channel: "TELEGRAM", status: "queued" }]);
    expect(r.enqueued).toHaveLength(1);
  });
});

describe("the age gate", () => {
  it("is inclusive at ALERTS_EXTERNAL_MAX_AGE_SEC: 600 s old goes, 601 s old does not", () => {
    expect(isStaleForExternal(NOW_SEC - 600, NOW_SEC, 600)).toBe(false);
    expect(isStaleForExternal(NOW_SEC - 601, NOW_SEC, 600)).toBe(true);
  });

  it("a fire exactly at the limit is queued; one second older is skipped and counted", async () => {
    const r = rig({ contacts: [contact("TELEGRAM")] });
    await r.dispatcher.dispatch(fire({ firedAt: NOW_SEC - 600 }), rule(["INBOX"]));
    await r.dispatcher.dispatch(fire({ firedAt: NOW_SEC - 601 }), rule(["INBOX"]));
    await r.dispatcher.flush();
    expect(r.enqueued).toHaveLength(1);
    expect(r.dispatcher.stats()).toMatchObject({ ageGated: 1, queued: 1 });
  });

  it("a replaying pass (every fire stale) costs no contact lookup at all, and logs one summary line", async () => {
    const r = rig({ contacts: [contact("TELEGRAM")] });
    for (let i = 0; i < 50; i += 1) {
      await r.dispatcher.dispatch(fire({ firedAt: NOW_SEC - 86_400 * 5 }), rule(["INBOX"]));
    }
    await r.dispatcher.flush();
    expect(r.lookups).toEqual([]);
    expect(r.enqueued).toEqual([]);
    expect(r.dispatcher.stats().ageGated).toBe(50);
    const ageLines = r.info.mock.calls.filter(([msg]) => String(msg).includes("age-gated"));
    expect(ageLines).toHaveLength(1);
    expect(ageLines[0][1]).toMatchObject({ skipped: 50, maxAgeSec: 600, oldestAgeSec: 86_400 * 5 });

    // The next replaying pass inside the minute is counted, not logged again.
    await r.dispatcher.dispatch(fire({ firedAt: NOW_SEC - 86_400 }), rule(["INBOX"]));
    await r.dispatcher.flush();
    expect(r.info.mock.calls.filter(([msg]) => String(msg).includes("age-gated"))).toHaveLength(1);
    expect(r.dispatcher.stats().ageGated).toBe(51);
  });

  it("the enqueue-only channel re-checks the gate itself when called directly", async () => {
    const enqueue = vi.fn(async () => 1);
    const channel = new TelegramChannel({ enqueue }, CONFIG, () => NOW_SEC * 1000);
    const stale = await channel.deliver(fire({ firedAt: NOW_SEC - 601 }), rule(["INBOX"]), contact("TELEGRAM"));
    expect(stale).toEqual({ channel: "TELEGRAM", status: "skipped", detail: "older than the external age gate" });
    const noContact = await channel.deliver(fire(), rule(["INBOX"]));
    expect(noContact.status).toBe("skipped");
    const wrongChannel = await channel.deliver(fire(), rule(["INBOX"]), contact("DISCORD"));
    expect(wrongChannel.status).toBe("skipped");
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("one lookup per pass, memoised", () => {
  it("one ANY lookup over the owners that fired, however many fires", async () => {
    const r = rig({ contacts: [contact("TELEGRAM"), contact("TELEGRAM", { owner: OTHER })] });
    await r.dispatcher.dispatch(fire(), rule(["INBOX"]));
    await r.dispatcher.dispatch(fire({ owner: OTHER }), rule(["INBOX"], { owner: OTHER }));
    await r.dispatcher.dispatch(fire(), rule(["INBOX"]));
    await r.dispatcher.flush();
    expect(r.lookups).toEqual([[OWNER, OTHER]]);
    expect(r.enqueued.map((e) => e.owner)).toEqual([OWNER, OTHER, OWNER]);
  });

  it(`reuses an owner's answer for ${CONTACT_MEMO_TTL_MS / 1000}s — a fresh link can miss fires that long`, async () => {
    const r = rig({ contacts: [] });
    expect(await deliverOnce(r, rule(["INBOX"]))).toEqual([]);
    expect(r.lookups).toHaveLength(1);

    // The wallet links Telegram; inside the memo window its fires still see "no contacts".
    r.setContacts([contact("TELEGRAM")]);
    r.setNow(NOW_SEC + 59);
    expect(await deliverOnce(r, rule(["INBOX"]), fire({ firedAt: NOW_SEC + 55 }))).toEqual([]);
    expect(r.lookups).toHaveLength(1);

    // Past the window the next pass asks again and delivers.
    r.setNow(NOW_SEC + 60);
    expect(await deliverOnce(r, rule(["INBOX"]), fire({ firedAt: NOW_SEC + 58 }))).toEqual(["TELEGRAM"]);
    expect(r.lookups).toHaveLength(2);
  });

  it("a failed lookup sends nothing this pass and is not memoised", async () => {
    const enqueue = vi.fn(async () => 1);
    const failing = new ChannelDispatcher(
      [new TelegramChannel({ enqueue }, CONFIG, () => NOW_SEC * 1000)],
      quietLogger().logger,
      {
        contacts: {
          listActiveByOwners: vi
            .fn()
            .mockRejectedValueOnce(new Error("pool exhausted"))
            .mockResolvedValueOnce([contact("TELEGRAM")]),
        },
        maxAgeSec: 600,
        nowMs: () => NOW_SEC * 1000,
      },
    );
    await failing.dispatch(fire(), rule(["INBOX"]));
    await expect(failing.flush()).resolves.toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    await failing.dispatch(fire(), rule(["INBOX"]));
    expect(await failing.flush()).toEqual([{ channel: "TELEGRAM", status: "queued" }]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("an enqueue that throws costs that one message, never the others or the pass", async () => {
    const logger = quietLogger();
    const good: NewAlertOutboxItem[] = [];
    const dispatcher = new ChannelDispatcher(
      [
        new TelegramChannel(
          {
            enqueue: async () => {
              throw new Error("insert failed");
            },
          },
          CONFIG,
          () => NOW_SEC * 1000,
        ),
        new DiscordChannel(
          {
            enqueue: async (item) => {
              good.push(item);
              return 1;
            },
          },
          CONFIG,
          () => NOW_SEC * 1000,
        ),
      ],
      logger.logger,
      {
        contacts: { listActiveByOwners: async () => [contact("TELEGRAM"), contact("DISCORD")] },
        maxAgeSec: 600,
        nowMs: () => NOW_SEC * 1000,
      },
    );
    await dispatcher.dispatch(fire(), rule(["INBOX"]));
    const results = await dispatcher.flush();
    expect(results).toEqual([
      { channel: "TELEGRAM", status: "failed", detail: "insert failed" },
      { channel: "DISCORD", status: "queued" },
    ]);
    expect(good).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

// ------------------------------------------------------------------------------

/**
 * Today's dispatch loop, verbatim from before contacts existed — the reference
 * the byte-identical pin compares against. It must never be edited to make a
 * test pass; it is what production did.
 */
async function legacyDispatch(
  byName: Map<AlertChannel, NotificationChannel>,
  notification: AlertNotification,
  theRule: AlertRule,
): Promise<DeliveryResult[]> {
  const results: DeliveryResult[] = [];
  for (const name of theRule.channels) {
    if (name === "INBOX") continue;
    const channel = byName.get(name);
    if (!channel) {
      results.push({ channel: name, status: "disabled", detail: "no such channel" });
      continue;
    }
    try {
      results.push(await channel.deliver(notification, theRule));
    } catch (err) {
      results.push({ channel: name, status: "failed", detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

describe("byte-identical to today when nothing external can run", () => {
  const RULES = [
    ["INBOX"],
    ["INBOX", "EMAIL"],
    ["INBOX", "SMS", "WEB_PUSH"],
    ["INBOX", "EMAIL", "SMS"],
  ];

  async function compare(r: Rig, channels: string[], legacyChannels: Map<AlertChannel, NotificationChannel>) {
    const n = fire();
    const now = await r.dispatcher.dispatch(n, rule(channels));
    const flushed = await r.dispatcher.flush();
    const before = await legacyDispatch(legacyChannels, n, rule(channels));
    expect(JSON.stringify(now)).toBe(JSON.stringify(before));
    expect(flushed).toEqual([]);
  }

  function legacyChannels(): Map<AlertChannel, NotificationChannel> {
    const { logger } = quietLogger();
    return new Map<AlertChannel, NotificationChannel>([
      ["INBOX", new InboxChannel()],
      ["EMAIL", new EmailChannel(CONFIG, logger)],
      ["SMS", new SmsChannel(CONFIG, logger)],
    ]);
  }

  it("both flags off: no external channel registered ⇒ identical results, no lookup, no enqueue", async () => {
    const r = rig({ register: [], contacts: [contact("TELEGRAM"), contact("DISCORD")] });
    expect(r.dispatcher.externalActive).toBe(false);
    // With the flags off even a rule that NAMES an external channel reads exactly as before.
    for (const channels of [...RULES, ["INBOX", "TELEGRAM"], ["INBOX", "DISCORD", "EMAIL"]]) {
      await compare(r, channels, legacyChannels());
    }
    expect(r.lookups).toEqual([]);
    expect(r.enqueued).toEqual([]);
  });

  it("flags on, zero contacts: identical results and no enqueue", async () => {
    const r = rig({ contacts: [] });
    expect(r.dispatcher.externalActive).toBe(true);
    for (const channels of RULES) await compare(r, channels, legacyChannels());
    expect(r.enqueued).toEqual([]);
  });

  it("the pre-contacts constructor (no external options) never buffers or looks anything up", async () => {
    const r = rig({ withExternal: false, contacts: [contact("TELEGRAM")] });
    expect(r.dispatcher.externalActive).toBe(false);
    await compare(r, ["INBOX"], legacyChannels());
    expect(r.lookups).toEqual([]);
    expect(r.enqueued).toEqual([]);
  });
});
