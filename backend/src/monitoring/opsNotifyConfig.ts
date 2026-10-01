import { isRecord } from "../notify/common";
import { discordTokenFromUrl, parseDiscordWebhookUrl } from "../notify/discordWebhookApi";
import { SECRET_BOX_HKDF_INFO_OPS, SecretBox, decodeSecretBoxKey, resolveSecretBox } from "../notify/secretBox";
import { TELEGRAM_CHAT_ID_RE, parseTelegramBotToken, parseTelegramBotUrl } from "../notify/telegramApi";
import type { OpsNotifyConfig, OpsNotifyWireFormat } from "../types";
import { urlHost } from "./opsNotifyTransport";

/**
 * The ops pager's runtime configuration record, written by the :9090
 * dashboard into explorer meta beside `ops:notify:state`, and its resolution
 * against the OPS_NOTIFY_* env leg.
 *
 * Precedence is per WHOLE record, exactly like `resolveReceiptBackfillEnabled`:
 * a record that parses AND whose every sealed secret opens wins outright;
 * anything else (blank, absent, malformed, sealed under a key this process
 * does not hold) means env. The two are never merged, so a Discord URL from
 * one source can never pair with a Telegram chat from the other. The one env
 * value a dashboard record always takes is the heartbeat URL, which the record
 * cannot hold (env-only by ruling O8).
 *
 * Only `sealed` fields hold a secret (AES-256-GCM via notify/secretBox, AAD
 * scope `ops:notify`); every other field is display metadata, so serving the
 * masked view never needs an unseal.
 */

export const META_OPS_NOTIFY_CONFIG = "ops:notify:config";
export const OPS_NOTIFY_CONFIG_VERSION = 1;
/** AAD scope for every secret in the record. */
export const OPS_NOTIFY_SEAL_SCOPE = "ops:notify";
/**
 * AAD field per secret. Stable forever: a sealed value only opens under the
 * field it was sealed with, so renaming one orphans every stored record.
 */
export const OPS_NOTIFY_SEAL_FIELDS = {
  discord: "discord.webhook",
  telegram: "telegram.token",
} as const;
export const OPS_NOTIFY_REMIND_HOURS_MIN = 1;
export const OPS_NOTIFY_REMIND_HOURS_MAX = 168;
/** Default `updatedBy` for a dashboard save. */
export const OPS_NOTIFY_UPDATED_BY_DASHBOARD = "dashboard";

export type OpsNotifyKeyStatus = "ok" | "mismatch" | "none";
/** `meta`: the dashboard-saved record in explorer meta won; `env`: the OPS_NOTIFY_* leg applies. */
export type OpsNotifyConfigSource = "meta" | "env";
/**
 * What happened to the stored record: none stored, stored but not a valid v1
 * record, valid but a secret would not open, or applied.
 */
export type OpsNotifyRecordState = "absent" | "malformed" | "unreadable" | "applied";

// ------------------------------------------------------------------ record --

export interface OpsNotifyDiscordRecord {
  readonly enabled: boolean;
  /** `enc:v1:` sealed canonical webhook URL, or null when unset. */
  readonly sealed: string | null;
  readonly host: string | null;
  readonly webhookId: string | null;
  /** Last 4 characters of the webhook token. */
  readonly last4: string | null;
}

export interface OpsNotifyTelegramRecord {
  readonly enabled: boolean;
  /** `enc:v1:` sealed bot token, or null when unset. */
  readonly sealed: string | null;
  readonly botId: string | null;
  /** Last 4 characters of the bot token. */
  readonly last4: string | null;
  /** An identifier, not a credential (ruling O5) — stored and shown in full. */
  readonly chatId: string | null;
}

export interface OpsNotifyConfigRecordV1 {
  readonly v: typeof OPS_NOTIFY_CONFIG_VERSION;
  readonly updatedAt: number;
  readonly updatedBy: string;
  /** keyId of the key the secrets were sealed under; null when none are stored. */
  readonly keyId: string | null;
  readonly enabled: boolean;
  readonly remindHours: number;
  readonly channels: {
    readonly discord: OpsNotifyDiscordRecord;
    readonly telegram: OpsNotifyTelegramRecord;
  };
}

export type ParsedOpsNotifyRecord =
  | { readonly state: "absent" }
  | { readonly state: "malformed" }
  | { readonly state: "parsed"; readonly record: OpsNotifyConfigRecordV1 };

const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";

function isRemindHours(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= OPS_NOTIFY_REMIND_HOURS_MIN &&
    value <= OPS_NOTIFY_REMIND_HOURS_MAX
  );
}

function parseDiscordRecord(value: unknown): OpsNotifyDiscordRecord | null {
  if (!isRecord(value)) return null;
  const { enabled, sealed, host, webhookId, last4 } = value;
  if (typeof enabled !== "boolean") return null;
  if (!isNullableString(sealed) || (sealed !== null && !SecretBox.isSealed(sealed))) return null;
  if (!isNullableString(host) || !isNullableString(webhookId) || !isNullableString(last4)) return null;
  if (enabled && sealed === null) return null;
  return { enabled, sealed, host, webhookId, last4 };
}

function parseTelegramRecord(value: unknown): OpsNotifyTelegramRecord | null {
  if (!isRecord(value)) return null;
  const { enabled, sealed, botId, last4, chatId } = value;
  if (typeof enabled !== "boolean") return null;
  if (!isNullableString(sealed) || (sealed !== null && !SecretBox.isSealed(sealed))) return null;
  if (!isNullableString(botId) || !isNullableString(last4) || !isNullableString(chatId)) return null;
  if (chatId !== null && !TELEGRAM_CHAT_ID_RE.test(chatId)) return null;
  if (enabled && (sealed === null || chatId === null)) return null;
  return { enabled, sealed, botId, last4, chatId };
}

/**
 * Parse a stored value into a v1 record. Valid means every invariant a save
 * enforces holds (an enabled channel carries its secret, a chat id has the
 * Bot API shape) — a hand-edited or truncated value is `malformed`, not a
 * half-trusted record.
 */
export function parseOpsNotifyConfigRecord(raw: string | null | undefined): ParsedOpsNotifyRecord {
  if (raw == null || raw.trim() === "") return { state: "absent" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { state: "malformed" };
  }
  if (!isRecord(value) || value.v !== OPS_NOTIFY_CONFIG_VERSION) return { state: "malformed" };
  const { updatedAt, updatedBy, keyId, enabled, remindHours, channels } = value;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return { state: "malformed" };
  if (typeof updatedBy !== "string" || !isNullableString(keyId)) return { state: "malformed" };
  if (typeof enabled !== "boolean" || !isRemindHours(remindHours) || !isRecord(channels)) return { state: "malformed" };
  const discord = parseDiscordRecord(channels.discord);
  const telegram = parseTelegramRecord(channels.telegram);
  if (!discord || !telegram) return { state: "malformed" };
  return {
    state: "parsed",
    record: { v: OPS_NOTIFY_CONFIG_VERSION, updatedAt, updatedBy, keyId, enabled, remindHours, channels: { discord, telegram } },
  };
}

// -------------------------------------------------------------------- keys --

export interface OpsNotifyKeys {
  /** Null when there is no usable key material: nothing opens, nothing new is sealed. */
  readonly box: SecretBox | null;
  readonly keySource: "env" | "derived" | null;
  /** Why `box` is null, naming env variables only. */
  readonly reason: string | null;
  /** Non-fatal key problems, naming env variables only. */
  readonly warnings: readonly string[];
}

/**
 * Key material for the store: OPS_NOTIFY_CONFIG_KEY (32 bytes base64), else
 * HKDF-SHA256 from MONITOR_INGEST_TOKEN under {@link SECRET_BOX_HKDF_INFO_OPS};
 * OPS_NOTIFY_CONFIG_KEY_PREV opens values only. A SET but malformed dedicated
 * key yields no box rather than the derived one — guessing which key the
 * operator meant would seal under a key nobody can reproduce.
 */
export function resolveOpsNotifyKeys(env: OpsNotifyConfig, ingestToken: string | undefined): OpsNotifyKeys {
  const warnings: string[] = [];
  if (env.configKeyPrev?.trim() && !decodeSecretBoxKey(env.configKeyPrev)) {
    warnings.push("OPS_NOTIFY_CONFIG_KEY_PREV is not 32 bytes of base64 — ignored");
  }
  const resolution = resolveSecretBox({
    key: env.configKey,
    prevKey: env.configKeyPrev,
    fallbackSecret: ingestToken,
    hkdfInfo: SECRET_BOX_HKDF_INFO_OPS,
  });
  if (resolution.box) return { box: resolution.box, keySource: resolution.keySource, reason: null, warnings };
  const reason = env.configKey?.trim()
    ? "OPS_NOTIFY_CONFIG_KEY is set but is not 32 bytes of base64"
    : "neither OPS_NOTIFY_CONFIG_KEY nor MONITOR_INGEST_TOKEN is set";
  return { box: null, keySource: null, reason, warnings };
}

// ------------------------------------------------------------------ masked --

export interface MaskedOpsNotifyDiscord {
  /** Receives pages when the master switch is on. */
  readonly enabled: boolean;
  readonly set: boolean;
  readonly host: string | null;
  readonly webhookId: string | null;
  readonly last4: string | null;
}

export interface MaskedOpsNotifyTelegram {
  readonly enabled: boolean;
  readonly set: boolean;
  readonly botId: string | null;
  readonly last4: string | null;
  readonly chatId: string | null;
}

/**
 * What GET /controls.json may serve (ruling O5): last 4 + host + the public
 * ids (Discord webhook id, Telegram bot id); the Telegram chat id in full.
 * Never a URL, a token, or a sealed value.
 */
export interface MaskedOpsNotifyConfig {
  readonly source: OpsNotifyConfigSource;
  readonly keyStatus: OpsNotifyKeyStatus;
  readonly recordState: OpsNotifyRecordState;
  /** Fingerprint of this process's current key; null without key material. */
  readonly keyId: string | null;
  readonly enabled: boolean;
  readonly remindHours: number;
  /** Heartbeat is env-only; this says whether one is configured. */
  readonly heartbeat: boolean;
  readonly channels: {
    readonly discord: MaskedOpsNotifyDiscord;
    readonly telegram: MaskedOpsNotifyTelegram;
  };
  /**
   * Env source only: the OPS_NOTIFY_WEBHOOK_URL leg when it is not already
   * shown as a channel row (slack, ntfy, generic, log, or a Discord/Telegram
   * URL beside its dedicated channel). Host only.
   */
  readonly webhook: { readonly format: OpsNotifyWireFormat; readonly host: string | null } | null;
  /** The stored record when one parsed, whether or not it won. */
  readonly record: { readonly updatedAt: number; readonly updatedBy: string; readonly keyId: string | null } | null;
}

const UNSET_DISCORD: MaskedOpsNotifyDiscord = { enabled: false, set: false, host: null, webhookId: null, last4: null };
const UNSET_TELEGRAM: MaskedOpsNotifyTelegram = { enabled: false, set: false, botId: null, last4: null, chatId: null };

/** Last 4 characters, or null for anything too short to hold a credential. */
function lastFour(secret: string | undefined): string | null {
  return secret && secret.length >= 8 ? secret.slice(-4) : null;
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function maskDiscordUrl(url: string): MaskedOpsNotifyDiscord {
  const strict = parseDiscordWebhookUrl(url);
  if (strict) {
    return { enabled: true, set: true, host: urlHost(url), webhookId: strict.webhookId, last4: lastFour(strict.token) };
  }
  // A relay or a malformed value: only the host, and the token tail when the
  // path still looks like /webhooks/<id>/<token>.
  const deliverable = isHttpUrl(url);
  return {
    enabled: deliverable,
    set: true,
    host: deliverable ? urlHost(url) : null,
    webhookId: null,
    last4: deliverable ? lastFour(discordTokenFromUrl(url)) : null,
  };
}

function maskTelegram(token: string | undefined, chatId: string | undefined, deliverable: boolean): MaskedOpsNotifyTelegram {
  const parsed = token ? parseTelegramBotToken(token) : null;
  return {
    enabled: deliverable,
    set: true,
    botId: parsed?.botId ?? null,
    last4: parsed ? lastFour(token) : null,
    chatId: chatId ?? null,
  };
}

/**
 * Masked view of the env leg. `enabled` per channel mirrors exactly which
 * destinations `buildOpsNotifyChannels` would build from the same config.
 */
export function maskEnvOpsNotifyConfig(
  env: OpsNotifyConfig,
  status: { keyStatus: OpsNotifyKeyStatus; recordState: OpsNotifyRecordState; keyId: string | null; record: OpsNotifyConfigRecordV1 | null },
): MaskedOpsNotifyConfig {
  const { format, webhookUrl, telegramChatId } = env;

  let discord = UNSET_DISCORD;
  let discordFromLegacy = false;
  if (env.discordWebhookUrl) {
    discord = parseDiscordWebhookUrl(env.discordWebhookUrl) ? maskDiscordUrl(env.discordWebhookUrl) : { ...UNSET_DISCORD, set: true };
  } else if (format === "discord" && webhookUrl !== undefined) {
    discord = maskDiscordUrl(webhookUrl);
    discordFromLegacy = true;
  }

  let telegram = UNSET_TELEGRAM;
  let telegramFromLegacy = false;
  if (env.telegramBotToken) {
    const deliverable =
      parseTelegramBotToken(env.telegramBotToken) !== null &&
      telegramChatId !== undefined &&
      TELEGRAM_CHAT_ID_RE.test(telegramChatId);
    telegram = maskTelegram(env.telegramBotToken, telegramChatId, deliverable);
  } else if (format === "telegram" && webhookUrl !== undefined) {
    // The webhook leg posts to any http(s) Bot API origin with any token shape
    // (a local Bot API server is legitimate), so only those two gate it.
    const deliverable = isHttpUrl(webhookUrl) && telegramChatId !== undefined;
    telegram = maskTelegram(parseTelegramBotUrl(webhookUrl)?.token, telegramChatId, deliverable);
    telegramFromLegacy = true;
  }

  let webhook: MaskedOpsNotifyConfig["webhook"] = null;
  if (format === "log") {
    // The dry run wins outright: the channels stay listed but receive nothing.
    webhook = { format, host: null };
    discord = { ...discord, enabled: false };
    telegram = { ...telegram, enabled: false };
  } else if (format && !(format === "discord" && discordFromLegacy) && !(format === "telegram" && telegramFromLegacy)) {
    webhook = { format, host: webhookUrl ? urlHost(webhookUrl) : null };
  }

  return {
    source: "env",
    keyStatus: status.keyStatus,
    recordState: status.recordState,
    keyId: status.keyId,
    enabled: env.enabled,
    remindHours: env.remindHours,
    heartbeat: Boolean(env.heartbeatUrl),
    channels: { discord, telegram },
    webhook,
    record: status.record ? recordStamp(status.record) : null,
  };
}

function recordStamp(record: OpsNotifyConfigRecordV1): NonNullable<MaskedOpsNotifyConfig["record"]> {
  return { updatedAt: record.updatedAt, updatedBy: record.updatedBy, keyId: record.keyId };
}

/** Masked view of a stored record — display metadata only, never an unseal. */
export function maskOpsNotifyRecord(
  record: OpsNotifyConfigRecordV1,
  env: OpsNotifyConfig,
  status: { keyStatus: OpsNotifyKeyStatus; recordState: OpsNotifyRecordState; keyId: string | null },
): MaskedOpsNotifyConfig {
  const { discord, telegram } = record.channels;
  return {
    source: "meta",
    keyStatus: status.keyStatus,
    recordState: status.recordState,
    keyId: status.keyId,
    enabled: record.enabled,
    remindHours: record.remindHours,
    heartbeat: Boolean(env.heartbeatUrl),
    channels: {
      discord: {
        enabled: discord.enabled,
        set: discord.sealed !== null,
        host: discord.host,
        webhookId: discord.webhookId,
        last4: discord.last4,
      },
      telegram: {
        enabled: telegram.enabled,
        set: telegram.sealed !== null,
        botId: telegram.botId,
        last4: telegram.last4,
        chatId: telegram.chatId,
      },
    },
    webhook: null,
    record: recordStamp(record),
  };
}

// ----------------------------------------------------------------- resolve --

export interface ResolvedOpsNotifyConfig {
  readonly source: OpsNotifyConfigSource;
  readonly keyStatus: OpsNotifyKeyStatus;
  readonly recordState: OpsNotifyRecordState;
  /** What the notifier and `buildOpsNotifyTransport` run on. Holds plaintext secrets: never serve or log it. */
  readonly effective: OpsNotifyConfig;
  /** The only part that may be served. */
  readonly masked: MaskedOpsNotifyConfig;
  /** The stored record when it parsed (applied or unreadable), else null. */
  readonly record: OpsNotifyConfigRecordV1 | null;
  /** A secret opened only under OPS_NOTIFY_CONFIG_KEY_PREV; the next save re-seals it. */
  readonly resealRecommended: boolean;
}

interface OpenedSecrets {
  readonly discordUrl: string | null;
  readonly telegramToken: string | null;
  readonly openedWithPrev: boolean;
}

type OpenOutcome =
  | ({ readonly ok: true } & OpenedSecrets)
  | { readonly ok: false; readonly keyStatus: OpsNotifyKeyStatus; readonly recordState: OpsNotifyRecordState };

/** Open one sealed value, or say why not. Never throws. */
function openSealed(
  box: SecretBox | null,
  sealed: string,
  field: string,
): { ok: true; plaintext: string; current: boolean } | { ok: false; keyStatus: OpsNotifyKeyStatus } {
  if (!box) return { ok: false, keyStatus: "none" };
  try {
    const detail = box.unsealDetailed(sealed, { scope: OPS_NOTIFY_SEAL_SCOPE, field });
    return { ok: true, plaintext: detail.plaintext, current: detail.current };
  } catch {
    return { ok: false, keyStatus: "mismatch" };
  }
}

function openRecord(record: OpsNotifyConfigRecordV1, box: SecretBox | null): OpenOutcome {
  let discordUrl: string | null = null;
  let telegramToken: string | null = null;
  let openedWithPrev = false;
  const { discord, telegram } = record.channels;
  if (discord.sealed !== null) {
    const opened = openSealed(box, discord.sealed, OPS_NOTIFY_SEAL_FIELDS.discord);
    if (!opened.ok) return { ok: false, keyStatus: opened.keyStatus, recordState: "unreadable" };
    // GCM guarantees the bytes are what was sealed; a value that no longer
    // meets the platform shape is a record this code cannot trust.
    if (!parseDiscordWebhookUrl(opened.plaintext)) return { ok: false, keyStatus: "ok", recordState: "malformed" };
    discordUrl = opened.plaintext;
    openedWithPrev ||= !opened.current;
  }
  if (telegram.sealed !== null) {
    const opened = openSealed(box, telegram.sealed, OPS_NOTIFY_SEAL_FIELDS.telegram);
    if (!opened.ok) return { ok: false, keyStatus: opened.keyStatus, recordState: "unreadable" };
    if (!parseTelegramBotToken(opened.plaintext)) return { ok: false, keyStatus: "ok", recordState: "malformed" };
    telegramToken = opened.plaintext;
    openedWithPrev ||= !opened.current;
  }
  return { ok: true, discordUrl, telegramToken, openedWithPrev };
}

/** The env leg as the effective config: unchanged, minus the key material. */
function envEffective(env: OpsNotifyConfig): OpsNotifyConfig {
  return {
    enabled: env.enabled,
    webhookUrl: env.webhookUrl,
    format: env.format,
    telegramChatId: env.telegramChatId,
    remindHours: env.remindHours,
    heartbeatUrl: env.heartbeatUrl,
    discordWebhookUrl: env.discordWebhookUrl,
    telegramBotToken: env.telegramBotToken,
  };
}

function recordEffective(record: OpsNotifyConfigRecordV1, opened: OpenedSecrets, env: OpsNotifyConfig): OpsNotifyConfig {
  const { discord, telegram } = record.channels;
  return {
    enabled: record.enabled,
    webhookUrl: undefined,
    format: undefined,
    telegramChatId: telegram.enabled ? (telegram.chatId ?? undefined) : undefined,
    remindHours: record.remindHours,
    heartbeatUrl: env.heartbeatUrl,
    discordWebhookUrl: discord.enabled ? (opened.discordUrl ?? undefined) : undefined,
    telegramBotToken: telegram.enabled ? (opened.telegramToken ?? undefined) : undefined,
  };
}

/**
 * Resolve the effective ops-notify config from the stored meta value and the
 * env leg. Pure: the same inputs always give the same answer, and nothing is
 * read or written. A parseable record whose every secret opens wins outright;
 * blank/absent/malformed means env; a secret that will not open means env and
 * keyStatus `mismatch` (or `none` when there is no key material at all). The
 * caller owns transient meta errors: when `meta.get` throws, keep the last
 * resolution instead of calling this with `undefined`, or a flaky read would
 * flap the pager between the two sources.
 */
export function resolveOpsNotifyConfig(
  metaRaw: string | null | undefined,
  env: OpsNotifyConfig,
  keys: OpsNotifyKeys,
): ResolvedOpsNotifyConfig {
  const keyId = keys.box?.keyId ?? null;
  const baseKeyStatus: OpsNotifyKeyStatus = keys.box ? "ok" : "none";
  const fromEnv = (
    recordState: OpsNotifyRecordState,
    keyStatus: OpsNotifyKeyStatus,
    record: OpsNotifyConfigRecordV1 | null,
  ): ResolvedOpsNotifyConfig => ({
    source: "env",
    keyStatus,
    recordState,
    effective: envEffective(env),
    masked: maskEnvOpsNotifyConfig(env, { keyStatus, recordState, keyId, record }),
    record,
    resealRecommended: false,
  });

  const parsed = parseOpsNotifyConfigRecord(metaRaw);
  if (parsed.state !== "parsed") return fromEnv(parsed.state, baseKeyStatus, null);
  const { record } = parsed;
  const opened = openRecord(record, keys.box);
  if (!opened.ok) return fromEnv(opened.recordState, opened.keyStatus, record);
  return {
    source: "meta",
    keyStatus: baseKeyStatus,
    recordState: "applied",
    effective: recordEffective(record, opened, env),
    masked: maskOpsNotifyRecord(record, env, { keyStatus: baseKeyStatus, recordState: "applied", keyId }),
    record,
    resealRecommended: opened.openedWithPrev,
  };
}

// ------------------------------------------------------------------- patch --

export interface OpsNotifyPatchError {
  readonly ok: false;
  /** 400 bad input, 403 no key material to seal with, 409 a kept secret no longer opens. */
  readonly status: 400 | 403 | 409;
  /** The offending field's name — never its value. */
  readonly field: string;
  readonly error: string;
}

export interface OpsNotifyPatchSuccess {
  readonly ok: true;
  readonly record: OpsNotifyConfigRecordV1;
  /** The value to store under {@link META_OPS_NOTIFY_CONFIG}. */
  readonly raw: string;
  /** Names of the fields this save changed, for a names-only log line. */
  readonly changed: readonly string[];
}

export type OpsNotifyPatchResult = OpsNotifyPatchSuccess | OpsNotifyPatchError;

const fail = (status: OpsNotifyPatchError["status"], field: string, error: string): OpsNotifyPatchError => ({
  ok: false,
  status,
  field,
  error,
});

/** A string patch: omitted = keep, `""` = clear, anything else = replace. */
export type OpsNotifyStringPatch =
  | { readonly kind: "keep" }
  | { readonly kind: "clear" }
  | { readonly kind: "set"; readonly value: string };

const KEEP: OpsNotifyStringPatch = { kind: "keep" };

function readStringPatch(container: Record<string, unknown>, key: string, field: string): OpsNotifyStringPatch | OpsNotifyPatchError {
  if (!(key in container) || container[key] === undefined) return KEEP;
  const value = container[key];
  if (typeof value !== "string") return fail(400, field, `${field} must be a string`);
  const trimmed = value.trim();
  return trimmed === "" ? { kind: "clear" } : { kind: "set", value: trimmed };
}

function readBoolean(container: Record<string, unknown>, key: string, field: string): boolean | undefined | OpsNotifyPatchError {
  if (!(key in container) || container[key] === undefined) return undefined;
  const value = container[key];
  return typeof value === "boolean" ? value : fail(400, field, `${field} must be true or false`);
}

function rejectUnknownKeys(container: Record<string, unknown>, allowed: readonly string[], prefix: string): OpsNotifyPatchError | null {
  for (const key of Object.keys(container)) {
    if (!allowed.includes(key)) {
      // The name is echoed (and may be logged) only when it looks like a field
      // name: a secret pasted as a key must not travel back out.
      const name = /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key) ? key : "(unrecognised)";
      const field = prefix ? `${prefix}.${name}` : name;
      return fail(400, field, `${field} is not a recognised field`);
    }
  }
  return null;
}

function isPatchError(value: unknown): value is OpsNotifyPatchError {
  return isRecord(value) && value.ok === false && typeof value.field === "string";
}

export interface OpsNotifyParsedPatch {
  readonly enabled: boolean | undefined;
  readonly remindHours: number | "default" | undefined;
  readonly discordEnabled: boolean | undefined;
  readonly discordWebhookUrl: OpsNotifyStringPatch;
  readonly telegramEnabled: boolean | undefined;
  readonly telegramBotToken: OpsNotifyStringPatch;
  readonly telegramChatId: OpsNotifyStringPatch;
}

function readRemindHours(body: Record<string, unknown>): number | "default" | undefined | OpsNotifyPatchError {
  if (!("remindHours" in body) || body.remindHours === undefined) return undefined;
  const value = body.remindHours;
  const range = `remindHours must be a whole number from ${OPS_NOTIFY_REMIND_HOURS_MIN} to ${OPS_NOTIFY_REMIND_HOURS_MAX}`;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return "default";
    if (!/^\d{1,3}$/.test(trimmed)) return fail(400, "remindHours", range);
    const n = Number(trimmed);
    return isRemindHours(n) ? n : fail(400, "remindHours", range);
  }
  if (typeof value !== "number") return fail(400, "remindHours", range);
  return isRemindHours(value) ? value : fail(400, "remindHours", range);
}

function readChannel(body: Record<string, unknown>, name: "discord" | "telegram"): Record<string, unknown> | undefined | OpsNotifyPatchError {
  if (!(name in body) || body[name] === undefined) return undefined;
  const value = body[name];
  return isRecord(value) ? value : fail(400, name, `${name} must be an object`);
}

/** Parse a POST body into a typed patch, or the first problem with it (field named, value never echoed). */
export function parseOpsNotifyPatch(body: unknown): OpsNotifyParsedPatch | OpsNotifyPatchError {
  if (!isRecord(body)) return fail(400, "body", "the request body must be a JSON object");
  const unknown = rejectUnknownKeys(body, ["enabled", "remindHours", "discord", "telegram"], "");
  if (unknown) return unknown;

  const enabled = readBoolean(body, "enabled", "enabled");
  if (isPatchError(enabled)) return enabled;
  const remindHours = readRemindHours(body);
  if (isPatchError(remindHours)) return remindHours;

  const discord = readChannel(body, "discord");
  if (isPatchError(discord)) return discord;
  let discordEnabled: boolean | undefined;
  let discordWebhookUrl: OpsNotifyStringPatch = KEEP;
  if (discord) {
    const extra = rejectUnknownKeys(discord, ["enabled", "webhookUrl"], "discord");
    if (extra) return extra;
    const e = readBoolean(discord, "enabled", "discord.enabled");
    if (isPatchError(e)) return e;
    discordEnabled = e;
    const url = readStringPatch(discord, "webhookUrl", "discord.webhookUrl");
    if (isPatchError(url)) return url;
    if (url.kind === "set") {
      const ref = parseDiscordWebhookUrl(url.value);
      if (!ref) {
        return fail(400, "discord.webhookUrl", "discord.webhookUrl is not a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)");
      }
      discordWebhookUrl = { kind: "set", value: ref.url };
    } else {
      discordWebhookUrl = url;
    }
  }

  const telegram = readChannel(body, "telegram");
  if (isPatchError(telegram)) return telegram;
  let telegramEnabled: boolean | undefined;
  let telegramBotToken: OpsNotifyStringPatch = KEEP;
  let telegramChatId: OpsNotifyStringPatch = KEEP;
  if (telegram) {
    const extra = rejectUnknownKeys(telegram, ["enabled", "botToken", "chatId"], "telegram");
    if (extra) return extra;
    const e = readBoolean(telegram, "enabled", "telegram.enabled");
    if (isPatchError(e)) return e;
    telegramEnabled = e;
    const token = readStringPatch(telegram, "botToken", "telegram.botToken");
    if (isPatchError(token)) return token;
    if (token.kind === "set" && !parseTelegramBotToken(token.value)) {
      return fail(400, "telegram.botToken", "telegram.botToken is not a BotFather token (<bot id>:<secret>)");
    }
    telegramBotToken = token;
    const chat = readStringPatch(telegram, "chatId", "telegram.chatId");
    if (isPatchError(chat)) return chat;
    if (chat.kind === "set" && !TELEGRAM_CHAT_ID_RE.test(chat.value)) {
      return fail(400, "telegram.chatId", "telegram.chatId must be a numeric Telegram chat id");
    }
    telegramChatId = chat;
  }

  return { enabled, remindHours, discordEnabled, discordWebhookUrl, telegramEnabled, telegramBotToken, telegramChatId };
}

/** A secret on the base record: absent, opened (plaintext + whether under the current key), or locked. */
type BaseSecret =
  | { readonly kind: "none" }
  | { readonly kind: "open"; readonly plaintext: string; readonly sealed: string; readonly current: boolean }
  | { readonly kind: "locked" };

function baseSecret(box: SecretBox | null, sealed: string | null, field: string): BaseSecret {
  if (sealed === null) return { kind: "none" };
  const opened = openSealed(box, sealed, field);
  return opened.ok ? { kind: "open", plaintext: opened.plaintext, sealed, current: opened.current } : { kind: "locked" };
}

function freshRecord(env: OpsNotifyConfig, stamp: { now: number; updatedBy: string }): OpsNotifyConfigRecordV1 {
  return {
    v: OPS_NOTIFY_CONFIG_VERSION,
    updatedAt: stamp.now,
    updatedBy: stamp.updatedBy,
    keyId: null,
    // Seeded from what the operator currently sees for the non-secret fields.
    // Env SECRETS are never copied into the record ("import env" is v1.1), so
    // a first save must carry every destination it wants.
    enabled: env.enabled,
    remindHours: clampRemindHours(env.remindHours),
    channels: {
      discord: { enabled: false, sealed: null, host: null, webhookId: null, last4: null },
      telegram: { enabled: false, sealed: null, botId: null, last4: null, chatId: null },
    },
  };
}

function clampRemindHours(hours: number): number {
  return Math.min(OPS_NOTIFY_REMIND_HOURS_MAX, Math.max(OPS_NOTIFY_REMIND_HOURS_MIN, Math.round(hours)));
}

/** The resulting secret: none, or plaintext plus the sealed form to store. */
type NextSecret = { readonly kind: "none" } | { readonly kind: "value"; readonly plaintext: string; readonly sealed: string | null };

function nextSecret(base: BaseSecret, patch: OpsNotifyStringPatch): NextSecret | "locked" {
  if (patch.kind === "clear") return { kind: "none" };
  if (patch.kind === "set") return { kind: "value", plaintext: patch.value, sealed: null };
  if (base.kind === "none") return { kind: "none" };
  if (base.kind === "locked") return "locked";
  // Kept under the current key: the stored bytes stay as they are. Opened only
  // under the PREV key: sealed again below, so a rotation finishes on save.
  return { kind: "value", plaintext: base.plaintext, sealed: base.current ? base.sealed : null };
}

/**
 * Apply a dashboard POST body to the stored record and return the record to
 * write. Field omitted = keep; `""` = clear; a string = replace; a non-string
 * where a string is expected = 400 naming the field. `remindHours` is 1..168
 * (`""` restores the env value). An enabled channel must end up with its
 * secret (and Telegram its chat id) — 400 naming the missing field — and the
 * master switch on needs at least one enabled channel. A secret can only be
 * stored with key material (403 otherwise), and a kept secret that no longer
 * opens must be re-entered or cleared (409). The base is the stored record
 * when one parses, else a fresh record seeded from the env leg's non-secret
 * fields. Pure; the caller reads `metaRaw` just before and writes `raw`.
 */
export function applyOpsNotifyPatch(
  metaRaw: string | null | undefined,
  body: unknown,
  env: OpsNotifyConfig,
  keys: OpsNotifyKeys,
  stamp: { now: number; updatedBy: string },
): OpsNotifyPatchResult {
  const patch = parseOpsNotifyPatch(body);
  if (isPatchError(patch)) return patch;

  const parsed = parseOpsNotifyConfigRecord(metaRaw);
  const base = parsed.state === "parsed" ? parsed.record : freshRecord(env, stamp);
  const box = keys.box;
  const baseDiscord = baseSecret(box, base.channels.discord.sealed, OPS_NOTIFY_SEAL_FIELDS.discord);
  const baseTelegram = baseSecret(box, base.channels.telegram.sealed, OPS_NOTIFY_SEAL_FIELDS.telegram);

  const discord = nextSecret(baseDiscord, patch.discordWebhookUrl);
  const telegram = nextSecret(baseTelegram, patch.telegramBotToken);
  const noKey = `no key material on this box (${keys.reason ?? "no key"}) — the dashboard stores no secrets until OPS_NOTIFY_CONFIG_KEY or MONITOR_INGEST_TOKEN is set`;
  const locked = (field: string): OpsNotifyPatchError =>
    box
      ? fail(409, field, `${field} was sealed under a key this process does not hold — re-enter it or clear it`)
      : fail(403, field, noKey);
  if (discord === "locked") return locked("discord.webhookUrl");
  if (telegram === "locked") return locked("telegram.botToken");
  if (!box && discord.kind === "value") return fail(403, "discord.webhookUrl", noKey);
  if (!box && telegram.kind === "value") return fail(403, "telegram.botToken", noKey);

  const chatId =
    patch.telegramChatId.kind === "keep"
      ? base.channels.telegram.chatId
      : patch.telegramChatId.kind === "clear"
        ? null
        : patch.telegramChatId.value;
  const enabled = patch.enabled ?? base.enabled;
  const remindHours =
    patch.remindHours === undefined
      ? base.remindHours
      : patch.remindHours === "default"
        ? clampRemindHours(env.remindHours)
        : patch.remindHours;
  const discordEnabled = patch.discordEnabled ?? base.channels.discord.enabled;
  const telegramEnabled = patch.telegramEnabled ?? base.channels.telegram.enabled;

  if (discordEnabled && discord.kind === "none") {
    return fail(400, "discord.webhookUrl", "discord.webhookUrl is required to enable discord");
  }
  if (telegramEnabled && telegram.kind === "none") {
    return fail(400, "telegram.botToken", "telegram.botToken is required to enable telegram");
  }
  if (telegramEnabled && chatId === null) {
    return fail(400, "telegram.chatId", "telegram.chatId is required to enable telegram");
  }
  if (enabled && !discordEnabled && !telegramEnabled) {
    // An "on" switch that pages nobody is refused rather than stored: the
    // record replaces env wholesale, so a first save from the env view that
    // omitted the destinations would otherwise silently stop the pager.
    return fail(400, "enabled", "turning ops pages on needs at least one enabled channel (discord or telegram)");
  }

  const sealField = (secret: NextSecret, field: string): string | null => {
    if (secret.kind === "none") return null;
    if (secret.sealed !== null) return secret.sealed;
    // Unreachable without a box: every keyless path holding a value returned 403 above.
    return box ? box.seal(secret.plaintext, { scope: OPS_NOTIFY_SEAL_SCOPE, field }) : null;
  };
  const discordSealed = sealField(discord, OPS_NOTIFY_SEAL_FIELDS.discord);
  const telegramSealed = sealField(telegram, OPS_NOTIFY_SEAL_FIELDS.telegram);
  const discordRef = discord.kind === "value" ? parseDiscordWebhookUrl(discord.plaintext) : null;
  const telegramRef = telegram.kind === "value" ? parseTelegramBotToken(telegram.plaintext) : null;

  const record: OpsNotifyConfigRecordV1 = {
    v: OPS_NOTIFY_CONFIG_VERSION,
    updatedAt: stamp.now,
    updatedBy: stamp.updatedBy,
    keyId: discordSealed !== null || telegramSealed !== null ? (box?.keyId ?? null) : null,
    enabled,
    remindHours,
    channels: {
      discord: {
        enabled: discordEnabled,
        sealed: discordSealed,
        host: discordRef ? urlHost(discordRef.url) : null,
        webhookId: discordRef?.webhookId ?? null,
        last4: discordRef ? lastFour(discordRef.token) : null,
      },
      telegram: {
        enabled: telegramEnabled,
        sealed: telegramSealed,
        botId: telegramRef?.botId ?? null,
        last4: telegram.kind === "value" ? lastFour(telegram.plaintext) : null,
        chatId,
      },
    },
  };

  const plaintextOf = (s: BaseSecret): string | null => (s.kind === "open" ? s.plaintext : null);
  const secretChanged = (b: BaseSecret, n: NextSecret): boolean =>
    b.kind === "locked" || plaintextOf(b) !== (n.kind === "value" ? n.plaintext : null);
  const changed: string[] = [];
  if (parsed.state !== "parsed" || enabled !== base.enabled) changed.push("enabled");
  if (parsed.state !== "parsed" || remindHours !== base.remindHours) changed.push("remindHours");
  if (discordEnabled !== base.channels.discord.enabled) changed.push("discord.enabled");
  if (secretChanged(baseDiscord, discord)) changed.push("discord.webhookUrl");
  if (telegramEnabled !== base.channels.telegram.enabled) changed.push("telegram.enabled");
  if (secretChanged(baseTelegram, telegram)) changed.push("telegram.botToken");
  if (chatId !== base.channels.telegram.chatId) changed.push("telegram.chatId");

  return { ok: true, record, raw: JSON.stringify(record), changed };
}
