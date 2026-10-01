import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { ILogger } from "../interfaces";
import {
  SECRET_BOX_HKDF_INFO_OPS,
  SECRET_BOX_IV_BYTES,
  SECRET_BOX_PREFIX,
  SECRET_BOX_TAG_BYTES,
  SecretBox,
  decodeSecretBoxKey,
  deriveSecretBoxKey,
  secretBoxKeyId,
} from "../notify/secretBox";
import type { OpsNotifyConfig } from "../types";
import {
  OPS_NOTIFY_REMIND_HOURS_MAX,
  OPS_NOTIFY_SEAL_FIELDS,
  OPS_NOTIFY_SEAL_SCOPE,
  applyOpsNotifyPatch,
  parseOpsNotifyConfigRecord,
  resolveOpsNotifyConfig,
  resolveOpsNotifyKeys,
  type OpsNotifyConfigRecordV1,
  type OpsNotifyKeys,
  type OpsNotifyPatchResult,
  type OpsNotifyPatchSuccess,
} from "./opsNotifyConfig";
import { FanoutTransport, WebhookTransport, buildOpsNotifyTransport, opsNotifyChannelStatuses } from "./opsNotifyTransport";

// ---------------------------------------------------------------- fixtures --

const DC_ID = "112233445566778899";
const DC_TOKEN = "Zq7Kx2Lm9Pw4Rt6Yb1Nc8Vd3Hs5Jf0Ga-Ue_Io2Ty7Re4Wq9Lk3Mn6Bv1Cx8Zs5Ad0Fg";
const DC_URL = `https://discord.com/api/webhooks/${DC_ID}/${DC_TOKEN}`;
const DC2_ID = "998877665544332211";
const DC2_TOKEN = "Hb4Np8Qs2Vx6Zc0Ek3Gm7Jr1Lt5Ow9Iy-Ua_Df4Sh8Kj2Wl6Pq0Rz3Te7Yv1Xn5Mb9Cq";
const DC2_URL = `https://discord.com/api/webhooks/${DC2_ID}/${DC2_TOKEN}`;
const TG_BOT_ID = "7123456789";
const TG_SECRET = "AAHq9Zr2Xw7Lm4Kp1Nv8Bt3Yc6Js5Df0Ge-Hu_Io";
const TG_TOKEN = `${TG_BOT_ID}:${TG_SECRET}`;
const TG2_SECRET = "BBGw3Ex8Rf2Tg6Yh0Uj4Ik9Ol1Pz5Am7Sn-Dq_Wc";
const TG2_TOKEN = `6012345678:${TG2_SECRET}`;
const TG_CHAT = "-1001234567890";
/** env-leg secrets that must never surface either. */
const SLACK_SECRET = "Wd8Fh3Jk6Lq1Zx4Cv7Bn0Mp";
const SLACK_URL = `https://hooks.slack.com/services/T0/B0/${SLACK_SECRET}`;
const HEARTBEAT_SECRET = "e4c1b9d2-7f3a-4b8e-9c6d";
const HEARTBEAT_URL = `https://hc-ping.com/${HEARTBEAT_SECRET}`;

/** Every bearer secret in play: the Discord tokens and the Telegram secret halves (bot ids are public). */
const ALL_SECRETS = [DC_TOKEN, DC2_TOKEN, TG_SECRET, TG2_SECRET, SLACK_SECRET, HEARTBEAT_SECRET];

const KEY_A = randomBytes(32).toString("base64");
const KEY_B = randomBytes(32).toString("base64");
const INGEST_TOKEN = "monitor-ingest-token-for-tests-only";

const ENV_BASE: OpsNotifyConfig = {
  enabled: false,
  webhookUrl: undefined,
  format: undefined,
  telegramChatId: undefined,
  remindHours: 24,
  heartbeatUrl: undefined,
};
/** Today's deployed shape: one Discord URL through the webhook leg. */
const ENV_DISCORD: OpsNotifyConfig = {
  ...ENV_BASE,
  enabled: true,
  webhookUrl: DC_URL,
  format: "discord",
  heartbeatUrl: HEARTBEAT_URL,
};

const keysFor = (configKey?: string, configKeyPrev?: string, ingestToken?: string): OpsNotifyKeys =>
  resolveOpsNotifyKeys({ ...ENV_BASE, configKey, configKeyPrev }, ingestToken);
const KEYS_A = keysFor(KEY_A);
const KEYS_B = keysFor(KEY_B);
const KEYS_NONE = keysFor();
const STAMP = { now: 1_700_000_000_000, updatedBy: "dashboard" };

const FULL_BODY = {
  enabled: true,
  remindHours: 6,
  discord: { enabled: true, webhookUrl: DC_URL },
  telegram: { enabled: true, botToken: TG_TOKEN, chatId: TG_CHAT },
};

function saved(result: OpsNotifyPatchResult): OpsNotifyPatchSuccess {
  if (!result.ok) throw new Error(`expected a successful patch, got ${result.status} ${result.field}`);
  return result;
}

function patchError(result: OpsNotifyPatchResult): { status: number; field: string } {
  if (result.ok) throw new Error("expected the patch to be refused");
  return { status: result.status, field: result.field };
}

/** A stored record holding both channels, sealed under `keys`. */
function storedFull(keys: OpsNotifyKeys = KEYS_A, env: OpsNotifyConfig = ENV_DISCORD): string {
  return saved(applyOpsNotifyPatch(undefined, FULL_BODY, env, keys, STAMP)).raw;
}

function sealedBytes(sealed: string): Buffer {
  return Buffer.from(sealed.slice(SECRET_BOX_PREFIX.length), "base64");
}

/** Flips one bit of the decoded payload, never a base64 character, so the tamper cannot fall in padding bits. */
function flipSealedByte(sealed: string, index: number): string {
  const raw = sealedBytes(sealed);
  raw[index] = raw[index] ^ 0x01;
  return `${SECRET_BOX_PREFIX}${raw.toString("base64")}`;
}

/** Every 5-character window of every secret: none may appear in a served or stored string. */
function expectNoSecret(serialised: string, secrets: readonly string[] = ALL_SECRETS): void {
  for (const secret of secrets) {
    expect(serialised.includes(secret)).toBe(false);
    for (let i = 0; i + 5 <= secret.length; i += 1) {
      if (serialised.includes(secret.slice(i, i + 5))) {
        throw new Error(`a 5-character window of a stored secret leaked at offset ${i}`);
      }
    }
  }
}

const silentLogger = (() => {
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
    level: "debug",
  } as unknown as ILogger;
  return logger;
})();

// -------------------------------------------------------------------- keys --

describe("resolveOpsNotifyKeys", () => {
  it("uses the dedicated key when it is 32 bytes of base64", () => {
    const keys = keysFor(KEY_A, undefined, INGEST_TOKEN);
    expect(keys.keySource).toBe("env");
    expect(keys.box?.keyId).toBe(secretBoxKeyId(decodeSecretBoxKey(KEY_A) as Buffer));
  });

  it("derives a stable key from MONITOR_INGEST_TOKEN under the ops HKDF label", () => {
    const one = keysFor(undefined, undefined, INGEST_TOKEN);
    const two = keysFor(undefined, undefined, INGEST_TOKEN);
    expect(one.keySource).toBe("derived");
    expect(one.box?.keyId).toBe(two.box?.keyId);
    expect(one.box?.keyId).toBe(secretBoxKeyId(deriveSecretBoxKey(INGEST_TOKEN, SECRET_BOX_HKDF_INFO_OPS)));
  });

  it("has no box without key material, and says why by variable name", () => {
    expect(KEYS_NONE.box).toBeNull();
    expect(KEYS_NONE.reason).toMatch(/OPS_NOTIFY_CONFIG_KEY.*MONITOR_INGEST_TOKEN/);
  });

  it("refuses a malformed dedicated key instead of falling back to the derived one", () => {
    const keys = keysFor("not-a-key", undefined, INGEST_TOKEN);
    expect(keys.box).toBeNull();
    expect(keys.reason).toMatch(/OPS_NOTIFY_CONFIG_KEY is set/);
    expect(keys.reason).not.toContain("not-a-key");
  });

  it("ignores a malformed previous key with a warning", () => {
    const keys = keysFor(KEY_A, "nope");
    expect(keys.box).not.toBeNull();
    expect(keys.warnings).toEqual([expect.stringMatching(/OPS_NOTIFY_CONFIG_KEY_PREV/)]);
  });
});

// -------------------------------------------------------------- precedence --

describe("resolveOpsNotifyConfig — whole-record precedence", () => {
  it("absent or blank meta means env, unchanged minus the key material", () => {
    const env = { ...ENV_DISCORD, configKey: KEY_A, configKeyPrev: KEY_B };
    for (const raw of [undefined, null, "", "   "]) {
      const r = resolveOpsNotifyConfig(raw, env, KEYS_A);
      expect(r.source).toBe("env");
      expect(r.recordState).toBe("absent");
      expect(r.keyStatus).toBe("ok");
      expect(r.record).toBeNull();
      expect(r.effective).toEqual(ENV_DISCORD);
      expect(r.effective.configKey).toBeUndefined();
      expect(r.effective.configKeyPrev).toBeUndefined();
    }
  });

  it("a malformed record means env and is never half-trusted", () => {
    const good = JSON.parse(storedFull()) as OpsNotifyConfigRecordV1;
    const bad: string[] = [
      "not json",
      "[]",
      JSON.stringify({ ...good, v: 2 }),
      JSON.stringify({ ...good, channels: undefined }),
      JSON.stringify({ ...good, remindHours: 0 }),
      JSON.stringify({ ...good, remindHours: OPS_NOTIFY_REMIND_HOURS_MAX + 1 }),
      JSON.stringify({ ...good, enabled: "yes" }),
      JSON.stringify({ ...good, channels: { ...good.channels, discord: { ...good.channels.discord, sealed: null } } }),
      JSON.stringify({ ...good, channels: { ...good.channels, discord: { ...good.channels.discord, sealed: DC_URL } } }),
      JSON.stringify({ ...good, channels: { ...good.channels, telegram: { ...good.channels.telegram, chatId: "@ops" } } }),
      JSON.stringify({ ...good, channels: { ...good.channels, telegram: { ...good.channels.telegram, chatId: null } } }),
    ];
    for (const raw of bad) {
      const r = resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_A);
      expect(r.source).toBe("env");
      expect(r.recordState).toBe("malformed");
      expect(r.effective).toEqual(ENV_DISCORD);
    }
  });

  it("a valid record wins outright: nothing from the env destinations survives", () => {
    const r = resolveOpsNotifyConfig(storedFull(), ENV_DISCORD, KEYS_A);
    expect(r.source).toBe("meta");
    expect(r.recordState).toBe("applied");
    expect(r.keyStatus).toBe("ok");
    expect(r.effective).toEqual({
      enabled: true,
      webhookUrl: undefined,
      format: undefined,
      telegramChatId: TG_CHAT,
      remindHours: 6,
      // Heartbeat is env-only by ruling, so it is the one env value a record takes.
      heartbeatUrl: HEARTBEAT_URL,
      discordWebhookUrl: DC_URL,
      telegramBotToken: TG_TOKEN,
    });
  });

  it("never merges halves: a Telegram-only record drops the env Discord destination entirely", () => {
    const raw = saved(
      applyOpsNotifyPatch(undefined, { enabled: true, telegram: { enabled: true, botToken: TG_TOKEN, chatId: TG_CHAT } }, ENV_DISCORD, KEYS_A, STAMP),
    ).raw;
    const r = resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_A);
    expect(r.effective.webhookUrl).toBeUndefined();
    expect(r.effective.discordWebhookUrl).toBeUndefined();
    const transport = buildOpsNotifyTransport(r.effective, silentLogger);
    expect(transport).toBeInstanceOf(WebhookTransport);
    expect([transport?.format, transport?.targetHost]).toEqual(["telegram", "api.telegram.org"]);
  });

  it("a disabled channel keeps its secret stored but out of the effective config", () => {
    const raw = saved(applyOpsNotifyPatch(storedFull(), { telegram: { enabled: false } }, ENV_DISCORD, KEYS_A, STAMP)).raw;
    const r = resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_A);
    expect(r.masked.channels.telegram).toMatchObject({ enabled: false, set: true });
    expect(r.effective.telegramBotToken).toBeUndefined();
    expect(r.effective.telegramChatId).toBeUndefined();
    expect(buildOpsNotifyTransport(r.effective, silentLogger)).toBeInstanceOf(WebhookTransport);
  });

  it("an unseal failure means env plus keyStatus mismatch — the record is reported, not applied", () => {
    const raw = storedFull(KEYS_A);
    const r = resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_B);
    expect(r.source).toBe("env");
    expect(r.keyStatus).toBe("mismatch");
    expect(r.recordState).toBe("unreadable");
    expect(r.effective).toEqual(ENV_DISCORD);
    expect(r.record).not.toBeNull();
    expect(r.masked.record?.keyId).toBe(KEYS_A.box?.keyId);
    expect(r.masked.keyId).toBe(KEYS_B.box?.keyId);
  });

  it("no key material with sealed secrets means env plus keyStatus none", () => {
    const r = resolveOpsNotifyConfig(storedFull(KEYS_A), ENV_DISCORD, KEYS_NONE);
    expect([r.source, r.keyStatus, r.recordState]).toEqual(["env", "none", "unreadable"]);
    expect(r.effective).toEqual(ENV_DISCORD);
  });

  it("a record holding no secrets applies without key material (a dashboard pause)", () => {
    const raw = saved(applyOpsNotifyPatch(undefined, { enabled: false }, ENV_DISCORD, KEYS_NONE, STAMP)).raw;
    const r = resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_NONE);
    expect([r.source, r.keyStatus, r.recordState]).toEqual(["meta", "none", "applied"]);
    expect(r.effective.enabled).toBe(false);
    expect(buildOpsNotifyTransport(r.effective, silentLogger)).toBeNull();
  });

  it("tampered or field-swapped ciphertext refuses to open (AAD binds each secret to its field)", () => {
    const good = JSON.parse(storedFull()) as OpsNotifyConfigRecordV1;
    const swapped = {
      ...good,
      channels: {
        discord: { ...good.channels.discord, sealed: good.channels.telegram.sealed },
        telegram: { ...good.channels.telegram, sealed: good.channels.discord.sealed },
      },
    };
    const sealed = good.channels.discord.sealed as string;
    const ctStart = SECRET_BOX_IV_BYTES + SECRET_BOX_TAG_BYTES;
    const lastByte = sealedBytes(sealed).length - 1;
    const tampered = [0, SECRET_BOX_IV_BYTES + 3, ctStart + 5, lastByte].map((index) => {
      const flipped = flipSealedByte(sealed, index);
      expect(sealedBytes(flipped).equals(sealedBytes(sealed))).toBe(false);
      return { ...good, channels: { ...good.channels, discord: { ...good.channels.discord, sealed: flipped } } };
    });
    for (const record of [swapped, ...tampered]) {
      const r = resolveOpsNotifyConfig(JSON.stringify(record), ENV_DISCORD, KEYS_A);
      expect([r.source, r.keyStatus]).toEqual(["env", "mismatch"]);
    }
  });

  it("the tamper helper changes the decoded payload on every seal, including the base64 tail", () => {
    // A character flip near the '==' tail can land in padding bits the decoder
    // discards: 148 sealed bytes end in a character carrying only 2 data bits.
    for (let i = 0; i < 64; i += 1) {
      const sealed = (JSON.parse(storedFull()) as OpsNotifyConfigRecordV1).channels.discord.sealed as string;
      const raw = sealedBytes(sealed);
      expect(sealed.endsWith("==")).toBe(raw.length % 3 === 1);
      const flipped = flipSealedByte(sealed, raw.length - 1);
      expect(sealedBytes(flipped).equals(raw)).toBe(false);
    }
  });

  it("a sealed value that opens but fails the platform shape is malformed", () => {
    const box = KEYS_A.box as SecretBox;
    const good = JSON.parse(storedFull()) as OpsNotifyConfigRecordV1;
    const record = {
      ...good,
      channels: {
        ...good.channels,
        discord: { ...good.channels.discord, sealed: box.seal("https://evil.example.test/x", { scope: OPS_NOTIFY_SEAL_SCOPE, field: OPS_NOTIFY_SEAL_FIELDS.discord }) },
      },
    };
    const r = resolveOpsNotifyConfig(JSON.stringify(record), ENV_DISCORD, KEYS_A);
    expect([r.source, r.recordState]).toEqual(["env", "malformed"]);
  });

  it("a record sealed under the previous key applies, flags a reseal, and the next save re-seals it", () => {
    const raw = storedFull(KEYS_A);
    const rotated = keysFor(KEY_B, KEY_A);
    const r = resolveOpsNotifyConfig(raw, ENV_DISCORD, rotated);
    expect(r.source).toBe("meta");
    expect(r.resealRecommended).toBe(true);
    const resaved = saved(applyOpsNotifyPatch(raw, { remindHours: 12 }, ENV_DISCORD, rotated, STAMP));
    expect(resaved.record.keyId).toBe(KEYS_B.box?.keyId);
    const after = resolveOpsNotifyConfig(resaved.raw, ENV_DISCORD, KEYS_B);
    expect(after.source).toBe("meta");
    expect(after.resealRecommended).toBe(false);
    expect(after.effective.discordWebhookUrl).toBe(DC_URL);
  });

  it("is pure: the same inputs resolve to the same answer", () => {
    const raw = storedFull();
    expect(resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_A)).toEqual(resolveOpsNotifyConfig(raw, ENV_DISCORD, KEYS_A));
  });
});

// ------------------------------------------------------------------ patch --

describe("applyOpsNotifyPatch — semantics", () => {
  it("a full save stores sealed secrets plus display metadata and names what changed", () => {
    const result = saved(applyOpsNotifyPatch(undefined, FULL_BODY, ENV_DISCORD, KEYS_A, STAMP));
    expect(result.record).toMatchObject({
      v: 1,
      updatedAt: STAMP.now,
      updatedBy: "dashboard",
      keyId: KEYS_A.box?.keyId,
      enabled: true,
      remindHours: 6,
      channels: {
        discord: { enabled: true, host: "discord.com", webhookId: DC_ID, last4: DC_TOKEN.slice(-4) },
        telegram: { enabled: true, botId: TG_BOT_ID, last4: TG_SECRET.slice(-4), chatId: TG_CHAT },
      },
    });
    expect(result.record.channels.discord.sealed?.startsWith(SECRET_BOX_PREFIX)).toBe(true);
    expect(result.record.channels.telegram.sealed?.startsWith(SECRET_BOX_PREFIX)).toBe(true);
    expect([...result.changed].sort()).toEqual(
      ["enabled", "remindHours", "discord.enabled", "discord.webhookUrl", "telegram.enabled", "telegram.botToken", "telegram.chatId"].sort(),
    );
    expect(parseOpsNotifyConfigRecord(result.raw)).toEqual({ state: "parsed", record: result.record });
  });

  it("omitted = keep: the stored secrets survive byte-for-byte", () => {
    const raw = storedFull();
    const before = JSON.parse(raw) as OpsNotifyConfigRecordV1;
    const result = saved(applyOpsNotifyPatch(raw, { remindHours: 48 }, ENV_DISCORD, KEYS_A, STAMP));
    expect(result.changed).toEqual(["remindHours"]);
    expect(result.record.channels).toEqual(before.channels);
    expect(resolveOpsNotifyConfig(result.raw, ENV_DISCORD, KEYS_A).effective.discordWebhookUrl).toBe(DC_URL);
  });

  it('"" = clear: the secret and its display metadata go', () => {
    const result = saved(applyOpsNotifyPatch(storedFull(), { discord: { enabled: false, webhookUrl: "" } }, ENV_DISCORD, KEYS_A, STAMP));
    expect(result.record.channels.discord).toEqual({ enabled: false, sealed: null, host: null, webhookId: null, last4: null });
    expect(result.changed).toEqual(["discord.enabled", "discord.webhookUrl"]);
    const chat = saved(applyOpsNotifyPatch(storedFull(), { telegram: { enabled: false, chatId: "" } }, ENV_DISCORD, KEYS_A, STAMP));
    expect(chat.record.channels.telegram.chatId).toBeNull();
  });

  it("a string = replace, and a pasted Discord URL is canonicalised before it is sealed", () => {
    const pasted = `  https://ptb.discordapp.com/api/v10/webhooks/${DC2_ID}/${DC2_TOKEN}/  `;
    const result = saved(applyOpsNotifyPatch(storedFull(), { discord: { webhookUrl: pasted } }, ENV_DISCORD, KEYS_A, STAMP));
    expect(result.changed).toEqual(["discord.webhookUrl"]);
    expect(result.record.channels.discord).toMatchObject({ host: "discord.com", webhookId: DC2_ID, last4: DC2_TOKEN.slice(-4) });
    expect(resolveOpsNotifyConfig(result.raw, ENV_DISCORD, KEYS_A).effective.discordWebhookUrl).toBe(DC2_URL);
  });

  it("replacing a secret with the same value is not reported as a change", () => {
    const result = saved(applyOpsNotifyPatch(storedFull(), { telegram: { botToken: TG_TOKEN } }, ENV_DISCORD, KEYS_A, STAMP));
    expect(result.changed).toEqual([]);
  });

  it("an object (e.g. the masked shape echoed back) where a string is expected is a 400 naming the field", () => {
    const cases: Array<[unknown, string]> = [
      [{ discord: { webhookUrl: { set: true, last4: "d0Fg" } } }, "discord.webhookUrl"],
      [{ telegram: { botToken: { set: true } } }, "telegram.botToken"],
      [{ telegram: { chatId: Number(TG_CHAT) } }, "telegram.chatId"],
      [{ telegram: { chatId: null } }, "telegram.chatId"],
      [{ discord: { webhookUrl: [DC_URL] } }, "discord.webhookUrl"],
      [{ discord: "on" }, "discord"],
      [{ telegram: [] }, "telegram"],
      [{ enabled: "true" }, "enabled"],
      [{ discord: { enabled: 1 } }, "discord.enabled"],
    ];
    for (const [body, field] of cases) {
      expect(patchError(applyOpsNotifyPatch(storedFull(), body, ENV_DISCORD, KEYS_A, STAMP))).toEqual({ status: 400, field });
    }
  });

  it("rejects a non-object body and unknown fields by name", () => {
    expect(patchError(applyOpsNotifyPatch(undefined, "x", ENV_DISCORD, KEYS_A, STAMP))).toEqual({ status: 400, field: "body" });
    expect(patchError(applyOpsNotifyPatch(undefined, [FULL_BODY], ENV_DISCORD, KEYS_A, STAMP))).toEqual({ status: 400, field: "body" });
    expect(patchError(applyOpsNotifyPatch(undefined, { minLevel: "warn" }, ENV_DISCORD, KEYS_A, STAMP))).toEqual({
      status: 400,
      field: "minLevel",
    });
    expect(patchError(applyOpsNotifyPatch(undefined, { discord: { webhook: DC_URL } }, ENV_DISCORD, KEYS_A, STAMP))).toEqual({
      status: 400,
      field: "discord.webhook",
    });
  });

  it("validates with the shared platform shapes", () => {
    const bad: Array<[unknown, string]> = [
      [{ discord: { webhookUrl: `http://discord.com/api/webhooks/${DC_ID}/${DC_TOKEN}` } }, "discord.webhookUrl"],
      [{ discord: { webhookUrl: `https://discord.evil.test/api/webhooks/${DC_ID}/${DC_TOKEN}` } }, "discord.webhookUrl"],
      [{ discord: { webhookUrl: `${DC_URL}?wait=true` } }, "discord.webhookUrl"],
      [{ telegram: { botToken: "123:short" } }, "telegram.botToken"],
      [{ telegram: { botToken: `bot${TG_TOKEN}` } }, "telegram.botToken"],
      [{ telegram: { chatId: "@nest_ops" } }, "telegram.chatId"],
    ];
    for (const [body, field] of bad) {
      expect(patchError(applyOpsNotifyPatch(storedFull(), body, ENV_DISCORD, KEYS_A, STAMP))).toEqual({ status: 400, field });
    }
  });

  it("remindHours is a whole number 1..168; a digit string is accepted and \"\" restores the env value", () => {
    for (const bad of [0, 169, 1.5, -3, "abc", "1e2", {}, true]) {
      expect(patchError(applyOpsNotifyPatch(storedFull(), { remindHours: bad }, ENV_DISCORD, KEYS_A, STAMP))).toEqual({
        status: 400,
        field: "remindHours",
      });
    }
    expect(saved(applyOpsNotifyPatch(storedFull(), { remindHours: 1 }, ENV_DISCORD, KEYS_A, STAMP)).record.remindHours).toBe(1);
    expect(saved(applyOpsNotifyPatch(storedFull(), { remindHours: 168 }, ENV_DISCORD, KEYS_A, STAMP)).record.remindHours).toBe(168);
    expect(saved(applyOpsNotifyPatch(storedFull(), { remindHours: " 12 " }, ENV_DISCORD, KEYS_A, STAMP)).record.remindHours).toBe(12);
    const env = { ...ENV_DISCORD, remindHours: 500 };
    expect(saved(applyOpsNotifyPatch(storedFull(), { remindHours: "" }, env, KEYS_A, STAMP)).record.remindHours).toBe(168);
  });

  it("enabling Telegram without both a token and a chat id is a 400 naming the missing field", () => {
    const fresh = (body: unknown) => patchError(applyOpsNotifyPatch(undefined, body, ENV_BASE, KEYS_A, STAMP));
    expect(fresh({ enabled: true, telegram: { enabled: true, chatId: TG_CHAT } })).toEqual({ status: 400, field: "telegram.botToken" });
    expect(fresh({ enabled: true, telegram: { enabled: true, botToken: TG_TOKEN } })).toEqual({ status: 400, field: "telegram.chatId" });
    expect(fresh({ enabled: true, discord: { enabled: true } })).toEqual({ status: 400, field: "discord.webhookUrl" });
    // Clearing what an enabled channel needs is the same refusal.
    expect(patchError(applyOpsNotifyPatch(storedFull(), { telegram: { chatId: "" } }, ENV_DISCORD, KEYS_A, STAMP))).toEqual({
      status: 400,
      field: "telegram.chatId",
    });
  });

  it("a first save from the env view that omits the destinations cannot silently stop the pager", () => {
    // Env is enabled with a Discord URL; the record replaces env wholesale and
    // env secrets are never copied in, so "save remind hours only" must refuse.
    expect(patchError(applyOpsNotifyPatch(undefined, { remindHours: 6 }, ENV_DISCORD, KEYS_A, STAMP))).toEqual({
      status: 400,
      field: "enabled",
    });
    const paused = saved(applyOpsNotifyPatch(undefined, { remindHours: 6 }, { ...ENV_DISCORD, enabled: false }, KEYS_A, STAMP));
    expect(paused.record.enabled).toBe(false);
    expect(paused.record.channels.discord.sealed).toBeNull();
  });

  it("without key material the store refuses to save a secret (403) but can store a pause", () => {
    expect(patchError(applyOpsNotifyPatch(undefined, FULL_BODY, ENV_DISCORD, KEYS_NONE, STAMP))).toEqual({
      status: 403,
      field: "discord.webhookUrl",
    });
    expect(
      patchError(applyOpsNotifyPatch(undefined, { telegram: { botToken: TG_TOKEN, chatId: TG_CHAT } }, ENV_BASE, KEYS_NONE, STAMP)),
    ).toEqual({ status: 403, field: "telegram.botToken" });
    const pause = saved(applyOpsNotifyPatch(undefined, { enabled: false }, ENV_DISCORD, KEYS_NONE, STAMP));
    expect(pause.record.keyId).toBeNull();
  });

  it("a kept secret that no longer opens must be re-entered or cleared (409); re-entering heals the record", () => {
    const raw = storedFull(KEYS_A);
    expect(patchError(applyOpsNotifyPatch(raw, { remindHours: 2 }, ENV_DISCORD, KEYS_B, STAMP))).toEqual({
      status: 409,
      field: "discord.webhookUrl",
    });
    expect(patchError(applyOpsNotifyPatch(raw, { discord: { webhookUrl: DC_URL } }, ENV_DISCORD, KEYS_B, STAMP))).toEqual({
      status: 409,
      field: "telegram.botToken",
    });
    const healed = saved(
      applyOpsNotifyPatch(raw, { discord: { webhookUrl: DC_URL }, telegram: { botToken: TG2_TOKEN } }, ENV_DISCORD, KEYS_B, STAMP),
    );
    const r = resolveOpsNotifyConfig(healed.raw, ENV_DISCORD, KEYS_B);
    expect([r.source, r.keyStatus]).toEqual(["meta", "ok"]);
    expect(r.effective.telegramBotToken).toBe(TG2_TOKEN);
  });

  it("a malformed stored value is replaced from a fresh base", () => {
    const result = saved(applyOpsNotifyPatch("{broken", FULL_BODY, ENV_DISCORD, KEYS_A, STAMP));
    expect(resolveOpsNotifyConfig(result.raw, ENV_DISCORD, KEYS_A).source).toBe("meta");
  });
});

// ---------------------------------------------------------------- masking --

describe("masking (ruling O5): last 4 + host + public ids, chat id in full", () => {
  it("env: today's Discord webhook leg shows as the Discord row", () => {
    const m = resolveOpsNotifyConfig(undefined, ENV_DISCORD, KEYS_A).masked;
    expect(m).toMatchObject({ source: "env", keyStatus: "ok", recordState: "absent", enabled: true, remindHours: 24, heartbeat: true });
    expect(m.channels.discord).toEqual({ enabled: true, set: true, host: "discord.com", webhookId: DC_ID, last4: DC_TOKEN.slice(-4) });
    expect(m.channels.telegram).toEqual({ enabled: false, set: false, botId: null, last4: null, chatId: null });
    expect(m.webhook).toBeNull();
    expect(m.keyId).toBe(KEYS_A.box?.keyId);
  });

  it("env: a Telegram bot URL leg shows bot id, token tail and the chat id in full", () => {
    const env: OpsNotifyConfig = {
      ...ENV_BASE,
      enabled: true,
      format: "telegram",
      webhookUrl: `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`,
      telegramChatId: TG_CHAT,
    };
    expect(resolveOpsNotifyConfig(undefined, env, KEYS_A).masked.channels.telegram).toEqual({
      enabled: true,
      set: true,
      botId: TG_BOT_ID,
      last4: TG_SECRET.slice(-4),
      chatId: TG_CHAT,
    });
  });

  it("env: dedicated channels take the rows and another webhook leg shows by format and host only", () => {
    const env: OpsNotifyConfig = {
      ...ENV_BASE,
      enabled: true,
      format: "slack",
      webhookUrl: SLACK_URL,
      discordWebhookUrl: DC2_URL,
      telegramBotToken: TG_TOKEN,
      telegramChatId: TG_CHAT,
    };
    const m = resolveOpsNotifyConfig(undefined, env, KEYS_A).masked;
    expect(m.channels.discord).toMatchObject({ enabled: true, webhookId: DC2_ID, last4: DC2_TOKEN.slice(-4) });
    expect(m.channels.telegram).toMatchObject({ enabled: true, botId: TG_BOT_ID, chatId: TG_CHAT });
    expect(m.webhook).toEqual({ format: "slack", host: "hooks.slack.com" });
  });

  it("env: an invalid dedicated value is shown as set but not delivering; the log dry run delivers nowhere", () => {
    const invalid = resolveOpsNotifyConfig(undefined, { ...ENV_BASE, enabled: true, discordWebhookUrl: "https://evil.example.test/x" }, KEYS_A);
    expect(invalid.masked.channels.discord).toEqual({ enabled: false, set: true, host: null, webhookId: null, last4: null });
    const dry = resolveOpsNotifyConfig(undefined, { ...ENV_BASE, enabled: true, format: "log", discordWebhookUrl: DC_URL }, KEYS_A);
    expect(dry.masked.webhook).toEqual({ format: "log", host: null });
    expect(dry.masked.channels.discord.enabled).toBe(false);
  });

  it("dashboard: the masked view comes from the record's display metadata", () => {
    const m = resolveOpsNotifyConfig(storedFull(), ENV_DISCORD, KEYS_A).masked;
    expect(m).toMatchObject({ source: "meta", recordState: "applied", enabled: true, remindHours: 6, heartbeat: true, webhook: null });
    expect(m.channels.discord).toEqual({ enabled: true, set: true, host: "discord.com", webhookId: DC_ID, last4: DC_TOKEN.slice(-4) });
    expect(m.channels.telegram).toEqual({ enabled: true, set: true, botId: TG_BOT_ID, last4: TG_SECRET.slice(-4), chatId: TG_CHAT });
    expect(m.record).toEqual({ updatedAt: STAMP.now, updatedBy: "dashboard", keyId: KEYS_A.box?.keyId });
  });
});

describe("secrecy: nothing served or stored carries a secret", () => {
  const ENV_EVERYTHING: OpsNotifyConfig = {
    ...ENV_BASE,
    enabled: true,
    format: "slack",
    webhookUrl: SLACK_URL,
    heartbeatUrl: HEARTBEAT_URL,
    discordWebhookUrl: DC2_URL,
    telegramBotToken: TG2_TOKEN,
    telegramChatId: TG_CHAT,
    configKey: KEY_A,
    configKeyPrev: KEY_B,
  };

  const resolutions = () => [
    resolveOpsNotifyConfig(undefined, ENV_EVERYTHING, KEYS_A),
    resolveOpsNotifyConfig(undefined, ENV_DISCORD, KEYS_A),
    resolveOpsNotifyConfig(storedFull(), ENV_EVERYTHING, KEYS_A),
    resolveOpsNotifyConfig(storedFull(KEYS_A), ENV_EVERYTHING, KEYS_B),
    resolveOpsNotifyConfig(storedFull(KEYS_A), ENV_EVERYTHING, KEYS_NONE),
  ];

  it("the masked view (env- or meta-sourced) holds no secret window, no sealed value, no key, and stays small", () => {
    for (const r of resolutions()) {
      const json = JSON.stringify(r.masked);
      expectNoSecret(json, [...ALL_SECRETS, KEY_A, KEY_B]);
      expect(json).not.toContain(SECRET_BOX_PREFIX);
      expect(json).not.toContain("hooks.slack.com/services");
      expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(2048);
    }
  });

  it("the stored record carries sealed values only — never a plaintext secret window", () => {
    const raw = storedFull();
    expectNoSecret(raw, [DC_TOKEN, TG_SECRET]);
    expect(raw).not.toContain("/api/webhooks/");
  });

  it("the per-channel status of the effective transport holds no secret, even after a send threw the URL", async () => {
    for (const r of resolutions()) {
      const fetchImpl = (async (input: string | URL | Request) => {
        throw new Error(`request to ${String(input)} failed`);
      }) as typeof fetch;
      const transport = buildOpsNotifyTransport(r.effective, silentLogger, fetchImpl);
      const result = await transport?.send({ kind: "test", title: "t", body: "b" });
      const json = JSON.stringify({ result, host: transport?.targetHost, channels: opsNotifyChannelStatuses(transport ?? null) });
      expectNoSecret(json);
      if (transport instanceof FanoutTransport) expect(transport.status().length).toBeGreaterThan(1);
    }
  });

  it("patch errors name the field and never echo the value — nor a secret pasted as a key", () => {
    const leaky: unknown[] = [
      { discord: { webhookUrl: `${DC_URL}?x=1` } },
      { telegram: { botToken: `${TG_TOKEN}!` } },
      { discord: { webhookUrl: { token: DC_TOKEN } } },
      { [TG_SECRET]: true },
      { discord: { [DC_TOKEN]: DC_URL } },
    ];
    for (const body of leaky) {
      const result = applyOpsNotifyPatch(undefined, body, ENV_BASE, KEYS_A, STAMP);
      expect(result.ok).toBe(false);
      expectNoSecret(JSON.stringify(result));
    }
    expect(patchError(applyOpsNotifyPatch(undefined, { [TG_SECRET]: true }, ENV_BASE, KEYS_A, STAMP)).field).toBe("(unrecognised)");
    expectNoSecret(JSON.stringify(applyOpsNotifyPatch(undefined, FULL_BODY, ENV_DISCORD, KEYS_NONE, STAMP)));
  });
});
