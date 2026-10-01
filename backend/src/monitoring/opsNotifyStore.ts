import type { IExplorerMeta } from "../database/repositories/explorer";
import type { ILogger } from "../interfaces";
import { errorMessage, type NotifyFailureClass } from "../notify/common";
import { DiscordWebhookClient, describeDiscordFailure } from "../notify/discordWebhookApi";
import { TelegramBotApi, describeTelegramFailure } from "../notify/telegramApi";
import type { OpsNotifyConfig } from "../types";
import type { OpsNotifyControl } from "./MonitoringServer";
import type { OpsNotifier } from "./OpsNotifier";
import {
  META_OPS_NOTIFY_CONFIG,
  OPS_NOTIFY_UPDATED_BY_DASHBOARD,
  applyOpsNotifyPatch,
  parseOpsNotifyPatch,
  resolveOpsNotifyConfig,
  type OpsNotifyKeys,
  type OpsNotifyPatchError,
  type ResolvedOpsNotifyConfig,
} from "./opsNotifyConfig";

/**
 * Bound on every read of the stored record (boot and the per-pass re-read).
 * The pg pool's own acquire timeout is 30s; a boot or a pass must not wait
 * that long behind a starved pool (2026-09-20: one orphaned pool waiter
 * parked the DEX live loop for two hours).
 */
export const OPS_NOTIFY_CONFIG_READ_TIMEOUT_MS = 5_000;
/**
 * A re-read is skipped while an earlier read is still outstanding past its
 * bound (no second pool waiter behind a starved pool), but only for this
 * long: a read that never settles must not wedge the re-read for good.
 */
export const OPS_NOTIFY_CONFIG_STUCK_READ_MS = 60_000;

/** Outcome of a side-effect-free destination check. `detail` is already token-redacted. */
export type OpsNotifyProbeOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** Discord's JSON `code` or Telegram's `error_code`; null when the platform said nothing readable. */
      readonly platformCode: number | null;
      readonly failure: NotifyFailureClass;
      readonly detail: string;
    };

/** Checks a new secret before it is stored (ruling O11). Must post nothing anywhere. */
export interface OpsNotifyProbes {
  /** GET on the webhook: returns the webhook object, posts nothing to the channel. */
  discord(webhookUrl: string): Promise<OpsNotifyProbeOutcome>;
  /** getMe: validates the token, sends nothing. */
  telegram(botToken: string): Promise<OpsNotifyProbeOutcome>;
}

export function createOpsNotifyProbes(fetchImpl: typeof fetch = globalThis.fetch): OpsNotifyProbes {
  return {
    async discord(webhookUrl) {
      const client = DiscordWebhookClient.fromUrl(webhookUrl, { fetchImpl });
      if (!client) return { ok: false, platformCode: null, failure: "rejected", detail: "not a Discord webhook URL" };
      const result = await client.probe();
      return result.ok
        ? { ok: true }
        : { ok: false, platformCode: result.code ?? null, failure: result.failure, detail: describeDiscordFailure(result) };
    },
    async telegram(botToken) {
      const result = await new TelegramBotApi(botToken, { fetchImpl }).getMe();
      return result.ok
        ? { ok: true }
        : { ok: false, platformCode: result.errorCode ?? null, failure: result.failure, detail: describeTelegramFailure(result) };
    },
  };
}

export interface OpsNotifyWriteSuccess {
  readonly ok: true;
  readonly resolved: ResolvedOpsNotifyConfig;
  /** Field names this write changed — names only, never values. */
  readonly changed: readonly string[];
}

export interface OpsNotifyWriteError {
  readonly ok: false;
  /**
   * 400 bad input, 403 no key material, 409 a kept secret no longer opens,
   * 422 a destination probe refused the new secret, 503 explorer meta
   * unreadable or unwritable.
   */
  readonly status: OpsNotifyPatchError["status"] | 422 | 503;
  readonly field?: string;
  readonly error: string;
  readonly platformCode?: number | null;
  readonly failure?: NotifyFailureClass;
}

export type OpsNotifyWriteResult = OpsNotifyWriteSuccess | OpsNotifyWriteError;

export type OpsNotifyBootRead = "read" | "timeout" | "error";

class ReadTimeout extends Error {
  constructor() {
    super(`explorer meta read exceeded ${OPS_NOTIFY_CONFIG_READ_TIMEOUT_MS}ms`);
  }
}

/** The stored-value form of "no record": blank, null and undefined all mean env. */
function normalizeRaw(raw: string | null | undefined): string {
  return raw == null || raw.trim() === "" ? "" : raw;
}

export interface OpsNotifyConfigStoreOptions {
  readonly clock?: () => number;
  readonly readTimeoutMs?: number;
  readonly probes?: OpsNotifyProbes;
}

/**
 * Owns the ops-notify record in explorer meta (`ops:notify:config`) for one
 * process: the current resolution against env, the bounded boot read, the
 * per-pass re-read, and dashboard saves and resets. Every change of the
 * resolution is pushed, in order, to the subscribers (the notifier's
 * applyConfig), so the in-process write path and the cross-process re-read
 * path cannot reorder each other.
 *
 * Reads never flip the stance on failure: a read that errors or times out
 * leaves the current resolution in force. Writes are serialised; a re-read
 * that finds a write in progress is skipped, since the write publishes its
 * own result.
 */
export class OpsNotifyConfigStore {
  private readonly logger: ILogger;
  private readonly clock: () => number;
  private readonly readTimeoutMs: number;
  private readonly probes: OpsNotifyProbes;
  private readonly listeners: Array<(resolved: ResolvedOpsNotifyConfig) => void> = [];
  private resolved: ResolvedOpsNotifyConfig;
  /** Normalised raw value the current resolution was made from. */
  private lastRaw = "";
  private writeChain: Promise<void> = Promise.resolve();
  private writing = 0;
  /** Bumped by every save/reset, so a re-read that started before one is discarded. */
  private writeGeneration = 0;
  /** Reads still outstanding, possibly past their bound. */
  private readsInFlight = 0;
  private lastReadStartedAt = 0;

  constructor(
    private readonly meta: IExplorerMeta,
    private readonly env: OpsNotifyConfig,
    private readonly keys: OpsNotifyKeys,
    logger: ILogger,
    options: OpsNotifyConfigStoreOptions = {},
  ) {
    this.logger = logger.child("ops-notify");
    this.clock = options.clock ?? (() => Date.now());
    this.readTimeoutMs = options.readTimeoutMs ?? OPS_NOTIFY_CONFIG_READ_TIMEOUT_MS;
    this.probes = options.probes ?? createOpsNotifyProbes();
    this.resolved = resolveOpsNotifyConfig("", env, keys);
  }

  /** The resolution in force. `effective` holds plaintext secrets: serve only `masked`. */
  public get current(): ResolvedOpsNotifyConfig {
    return this.resolved;
  }

  /** Called with every new resolution, synchronously and in order. */
  public subscribe(listener: (resolved: ResolvedOpsNotifyConfig) => void): void {
    this.listeners.push(listener);
  }

  /**
   * One bounded read at boot. On a timeout or an error the env resolution
   * stays in force and the notifier's first pass re-reads the record.
   */
  public async boot(): Promise<OpsNotifyBootRead> {
    try {
      this.adopt(await this.readBounded());
      return "read";
    } catch (err) {
      const timedOut = err instanceof ReadTimeout;
      this.logger.warn("Ops notify config could not be read at boot — paging from env until the next pass re-reads it", {
        key: META_OPS_NOTIFY_CONFIG,
        reason: timedOut ? "timeout" : "error",
        error: timedOut ? undefined : errorMessage(err),
      });
      return timedOut ? "timeout" : "error";
    }
  }

  /** Per-pass re-read (ExplorerPruner idiom). Never throws; holds the current resolution on any failure. */
  public async refresh(): Promise<void> {
    if (this.writing > 0) return;
    if (this.readsInFlight > 0 && this.clock() - this.lastReadStartedAt < OPS_NOTIFY_CONFIG_STUCK_READ_MS) return;
    const generation = this.writeGeneration;
    let raw: string;
    try {
      raw = await this.readBounded();
    } catch (err) {
      this.logger.debug("Ops notify config re-read failed — holding the current config", {
        error: errorMessage(err),
      });
      return;
    }
    // A save or reset that ran while this read was out published newer state
    // than this read may have seen.
    if (this.writing > 0 || generation !== this.writeGeneration) return;
    if (this.adopt(raw)) {
      const r = this.resolved;
      this.logger.info("Ops notify config changed in explorer meta — applying", {
        source: r.source,
        recordState: r.recordState,
        keyStatus: r.keyStatus,
      });
    }
  }

  /**
   * Apply a dashboard POST body: validate, check every NEW secret against its
   * platform (side-effect-free probes) before anything is written, then store
   * the record and publish the new resolution.
   */
  public save(body: unknown): Promise<OpsNotifyWriteResult> {
    return this.serialise(async () => {
      const patch = parseOpsNotifyPatch(body);
      if ("ok" in patch) return this.refuse(patch);

      let raw: string;
      try {
        raw = await this.readBounded();
      } catch (err) {
        return this.unavailable("read", err);
      }
      const result = applyOpsNotifyPatch(raw, body, this.env, this.keys, {
        now: this.clock(),
        updatedBy: OPS_NOTIFY_UPDATED_BY_DASHBOARD,
      });
      if (!result.ok) return this.refuse(result);

      const refused = await this.probeNewSecrets(
        patch.discordWebhookUrl.kind === "set" ? patch.discordWebhookUrl.value : undefined,
        patch.telegramBotToken.kind === "set" ? patch.telegramBotToken.value : undefined,
      );
      if (refused) return refused;

      try {
        await this.meta.set(META_OPS_NOTIFY_CONFIG, result.raw);
      } catch (err) {
        return this.unavailable("write", err);
      }
      this.writeGeneration += 1;
      this.adopt(result.raw);
      this.logger.info("Ops notify config saved via dashboard", {
        fields: result.changed,
        source: this.resolved.source,
        discord: this.resolved.masked.channels.discord.enabled,
        telegram: this.resolved.masked.channels.telegram.enabled,
      });
      return { ok: true, resolved: this.resolved, changed: result.changed };
    });
  }

  /** Blank the record so the OPS_NOTIFY_* env leg applies again. */
  public reset(): Promise<OpsNotifyWriteResult> {
    return this.serialise(async () => {
      try {
        await this.meta.set(META_OPS_NOTIFY_CONFIG, "");
      } catch (err) {
        return this.unavailable("write", err);
      }
      this.writeGeneration += 1;
      this.adopt("");
      this.logger.info("Ops notify config reset to env via dashboard");
      return { ok: true, resolved: this.resolved, changed: [] };
    });
  }

  private async probeNewSecrets(discordUrl: string | undefined, telegramToken: string | undefined): Promise<OpsNotifyWriteError | null> {
    const [discord, telegram] = await Promise.all([
      discordUrl !== undefined ? this.safeProbe(() => this.probes.discord(discordUrl)) : null,
      telegramToken !== undefined ? this.safeProbe(() => this.probes.telegram(telegramToken)) : null,
    ]);
    const refusal = (field: string, platform: string, outcome: OpsNotifyProbeOutcome | null): OpsNotifyWriteError | null => {
      if (!outcome || outcome.ok) return null;
      this.logger.warn("Ops notify config not saved — destination check failed", {
        field,
        platformCode: outcome.platformCode,
        failure: outcome.failure,
      });
      return {
        ok: false,
        status: 422,
        field,
        error: `${platform} did not accept ${field}: ${outcome.detail}`,
        platformCode: outcome.platformCode,
        failure: outcome.failure,
      };
    };
    return refusal("discord.webhookUrl", "Discord", discord) ?? refusal("telegram.botToken", "Telegram", telegram);
  }

  /** A probe that throws broke its contract; its message may carry the secret, so it is not passed on. */
  private async safeProbe(run: () => Promise<OpsNotifyProbeOutcome>): Promise<OpsNotifyProbeOutcome> {
    try {
      return await run();
    } catch {
      return { ok: false, platformCode: null, failure: "transient", detail: "the destination check failed unexpectedly" };
    }
  }

  private refuse(error: OpsNotifyPatchError): OpsNotifyPatchError {
    this.logger.info("Ops notify config save refused", { status: error.status, field: error.field });
    return error;
  }

  private unavailable(op: "read" | "write", err: unknown): OpsNotifyWriteError {
    this.logger.warn(`Ops notify config ${op} failed`, {
      key: META_OPS_NOTIFY_CONFIG,
      error: err instanceof ReadTimeout ? "timeout" : errorMessage(err),
    });
    return {
      ok: false,
      status: 503,
      error:
        op === "read"
          ? "could not read the stored ops-notify config (explorer meta) — nothing was changed; try again"
          : "could not write the stored ops-notify config (explorer meta) — reload to see whether it landed",
    };
  }

  /** Resolve `raw` and publish it when it differs from what is in force. True when it changed. */
  private adopt(raw: string | null | undefined): boolean {
    const normalized = normalizeRaw(raw);
    if (normalized === this.lastRaw) return false;
    this.lastRaw = normalized;
    this.resolved = resolveOpsNotifyConfig(normalized, this.env, this.keys);
    for (const listener of this.listeners) listener(this.resolved);
    return true;
  }

  private async readBounded(): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    this.readsInFlight += 1;
    this.lastReadStartedAt = this.clock();
    const read = Promise.resolve()
      .then(() => this.meta.get(META_OPS_NOTIFY_CONFIG))
      .finally(() => {
      this.readsInFlight -= 1;
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ReadTimeout()), this.readTimeoutMs);
      timer.unref?.();
    });
    try {
      return normalizeRaw(await Promise.race([read, timeout]));
    } finally {
      clearTimeout(timer);
    }
  }

  private serialise(task: () => Promise<OpsNotifyWriteResult>): Promise<OpsNotifyWriteResult> {
    this.writing += 1;
    const run = this.writeChain.then(task).finally(() => {
      this.writing -= 1;
    });
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * Wire a store to its notifier and return the dashboard control: every
 * resolution change is queued into the notifier (applied at its next pass
 * boundary), and the notifier's per-pass re-read goes through the store.
 */
export function bindOpsNotifyControl(notifier: OpsNotifier, store: OpsNotifyConfigStore): OpsNotifyControl {
  store.subscribe((resolved) => {
    void notifier.applyConfig(resolved.effective);
  });
  return {
    get available() {
      return notifier.available;
    },
    status: () => notifier.status(),
    configView: () => {
      const { source, keyStatus, masked } = store.current;
      return { source, keyStatus, config: masked };
    },
    sendTest: (channel) => notifier.sendTest(channel),
    saveConfig: (body) => store.save(body),
    resetConfig: () => store.reset(),
  };
}
