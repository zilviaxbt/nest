import express, { type NextFunction, type Request, type Response, type Router } from "express";

import type { IAlertsRepositories } from "../database/repositories/PgAlertsRepositories";
import type { IExplorerMeta } from "../database/repositories/explorer";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core";
import type { ILogger, IMetaRepository } from "../interfaces";
import type { AlertsConfig, NewAlertRule } from "../types";
import {
  META_ALERTS_HEARTBEAT,
  META_ALERTS_LAG_PREFIX,
  META_ALERTS_LAUNCHES_BLOCK,
  META_ALERTS_NATIVE_BLOCK,
  META_ALERTS_SWAPS_BLOCK,
  META_ALERTS_TRANSFERS_BLOCK,
} from "../alerts";
import type { ExternalChannelAvailability } from "../alerts/externalChannels";
import {
  ALERT_COOLDOWN_MAX_SEC,
  normalizeOwner,
  validateAlertLabel,
  validateAlertParams,
  validateAlertTarget,
} from "../alerts/params";

/**
 * Builds the `/api/alerts` router (spec §7) — rules CRUD, the inbox, and an
 * ops health surface. Mounted like createExplorerRouter, behind the optional
 * x-nest-api-token gate; because that gate is OPEN when API_AUTH_TOKEN is
 * unset, `owner` here is DATA scoping a query, never proof of identity — the
 * Next BFF is the layer that proves the session wallet matches it.
 *
 * Correctness owned here (not by callers):
 *  - params/target re-validation before every insert AND on params patches
 *    (against the STORED rule's condition) — the shared zod schemas' zod-free
 *    mirror, so a malformed rule cannot reach storage however it arrived;
 *  - the per-owner rule cap rides the repository's create transaction
 *    (`createWithCap`) — this router maps a full owner to 409;
 *  - cooldown_sec floor is clamped by the repository on every write path.
 */

export interface AlertsApiDeps {
  readonly repos: IAlertsRepositories;
  /** Postgres explorer meta — alerts watermarks/heartbeat/lag + explorer live watermark. */
  readonly explorerMeta: IExplorerMeta;
  /** Sync SQLite DEX meta — the DEX live watermark (created_block stamping). */
  readonly dexMeta: IMetaRepository;
  readonly config: AlertsConfig;
  /**
   * What THIS (api) role can serve per external channel — alerts/externalChannels
   * resolveExternalChannels for the process's role. Absent ⇒ both unavailable.
   */
  readonly externalChannels?: ExternalChannelAvailability;
}

function wrap(fn: (req: Request, res: Response) => unknown) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

/** Positive-integer route/query field, or undefined. */
function intOf(raw: unknown): number | undefined {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function limitOf(req: Request, fallback: number, max: number): number {
  const raw = Number.parseInt(String(req.query.limit ?? ""), 10);
  if (Number.isNaN(raw) || raw <= 0) return fallback;
  return Math.min(raw, max);
}

export function createAlertsRouter(deps: AlertsApiDeps, logger: ILogger): Router {
  const r = express.Router();
  const log = logger.child("alerts-api");
  const { repos, config } = deps;
  const json = express.json({ limit: "16kb" });

  /** Validated owner from a query param or body field; 400s when absent/invalid. */
  const requireOwner = (raw: unknown, res: Response): string | null => {
    const owner = normalizeOwner(raw);
    if (!owner) {
      res.status(400).json({ error: "invalid owner address" });
      return null;
    }
    return owner;
  };

  /**
   * Where "now" is on chain, per the freshest source watermark — the per-rule
   * floor (§4.3): the evaluator never fires a rule on blocks below this.
   */
  const currentBlock = async (): Promise<number> => {
    const dexLive = (await deps.dexMeta.getNumber(META_DEX_LAST_BLOCK)) ?? 0;
    const explorerLive = (await deps.explorerMeta.getNumber(META_EXPLORER_LAST_BLOCK)) ?? 0;
    return Math.max(dexLive, explorerLive);
  };

  // -------------------------------- rules ------------------------------------

  r.get("/rules", wrap(async (req, res) => {
    const owner = requireOwner(req.query.owner, res);
    if (!owner) return;
    const rules = await repos.rules.listByOwner(owner);
    res.json({ rules, count: rules.length, cap: config.maxRulesPerOwner });
  }));

  r.post("/rules", json, wrap(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const owner = requireOwner(body.owner, res);
    if (!owner) return;

    const condition = typeof body.condition === "string" ? body.condition : "";
    const target = validateAlertTarget(condition, body.target);
    if (!target.ok) return res.status(400).json({ error: target.error });
    const params = validateAlertParams(condition, body.params);
    if (!params.ok) return res.status(400).json({ error: params.error });

    const cooldownSec = body.cooldownSec;
    if (cooldownSec !== undefined) {
      if (
        typeof cooldownSec !== "number" ||
        !Number.isInteger(cooldownSec) ||
        cooldownSec < 0 ||
        cooldownSec > ALERT_COOLDOWN_MAX_SEC
      ) {
        return res.status(400).json({ error: "cooldownSec: must be an integer number of seconds" });
      }
    }
    if (body.oneShot !== undefined && typeof body.oneShot !== "boolean") {
      return res.status(400).json({ error: "oneShot: must be a boolean" });
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return res.status(400).json({ error: "enabled: must be a boolean" });
    }
    // Display text from the create picker ("CASHCAT / WETH"). Optional by
    // design — a rule is identified by its address and renders by address when
    // no name was offered — and scrubbed here because it is user-supplied text
    // that other views will print.
    const label = validateAlertLabel(body.label);
    if (!label.ok) return res.status(400).json({ error: label.error });

    const rule: NewAlertRule = {
      owner,
      targetType: target.targetType,
      target: target.target,
      condition,
      params: params.params,
      label: label.label,
      enabled: body.enabled,
      oneShot: body.oneShot,
      cooldownSec: cooldownSec,
      createdAt: Math.floor(Date.now() / 1000),
      createdBlock: await currentBlock(),
    };
    const created = await repos.rules.createWithCap(rule, config.maxRulesPerOwner);
    if (!created) {
      return res.status(409).json({
        error: `rule limit reached (${config.maxRulesPerOwner} per wallet — delete one to free a slot)`,
        cap: config.maxRulesPerOwner,
      });
    }
    return res.status(201).json({ rule: created });
  }));

  r.patch("/rules/:id", json, wrap(async (req, res) => {
    const id = intOf(req.params.id);
    if (!id) return res.status(400).json({ error: "invalid rule id" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const owner = requireOwner(body.owner, res);
    if (!owner) return;

    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return res.status(400).json({ error: "enabled: must be a boolean" });
    }
    if (body.oneShot !== undefined && typeof body.oneShot !== "boolean") {
      return res.status(400).json({ error: "oneShot: must be a boolean" });
    }
    if (body.cooldownSec !== undefined) {
      if (
        typeof body.cooldownSec !== "number" ||
        !Number.isInteger(body.cooldownSec) ||
        body.cooldownSec < 0 ||
        body.cooldownSec > ALERT_COOLDOWN_MAX_SEC
      ) {
        return res.status(400).json({ error: "cooldownSec: must be an integer number of seconds" });
      }
    }

    // Params can only be judged against the STORED rule's condition. The
    // owner-mismatch case answers 404 exactly like a missing rule, so the
    // route never confirms a foreign rule id exists.
    let params: Record<string, unknown> | undefined;
    if (body.params !== undefined) {
      const rule = await repos.rules.get(id);
      if (!rule || rule.owner !== owner) return res.status(404).json({ error: "rule not found" });
      const checked = validateAlertParams(rule.condition, body.params);
      if (!checked.ok) return res.status(400).json({ error: checked.error });
      params = checked.params;
    }

    if (
      params === undefined &&
      body.enabled === undefined &&
      body.oneShot === undefined &&
      body.cooldownSec === undefined
    ) {
      return res.status(400).json({ error: "patch must change at least one field" });
    }

    const updated = await repos.rules.patch(id, owner, {
      params,
      enabled: body.enabled,
      oneShot: body.oneShot,
      cooldownSec: body.cooldownSec,
      updatedAt: Math.floor(Date.now() / 1000),
    });
    if (!updated) return res.status(404).json({ error: "rule not found" });
    return res.json({ rule: updated });
  }));

  // Deletes ANY of the owner's rules, spent one-shots included — that is how a
  // wallet frees a slot against the cap (spec §10.11). Notifications, crossing
  // state and dedup rows cascade with it.
  r.delete("/rules/:id", wrap(async (req, res) => {
    const id = intOf(req.params.id);
    if (!id) return res.status(400).json({ error: "invalid rule id" });
    const owner = requireOwner(req.query.owner, res);
    if (!owner) return;
    const deleted = await repos.rules.delete(id, owner);
    if (!deleted) return res.status(404).json({ error: "rule not found" });
    return res.json({ deleted: true });
  }));

  // -------------------------------- inbox ------------------------------------

  r.get("/inbox", wrap(async (req, res) => {
    const owner = requireOwner(req.query.owner, res);
    if (!owner) return;
    const limit = limitOf(req, 50, 100);
    const cursor = intOf(req.query.cursor);
    const notifications = await repos.notifications.listByOwner(owner, limit, cursor);
    // id-cursor pagination (BIGSERIAL is fire-ordered, newest first): a full
    // page hands out the last id; a short page is the end.
    const nextCursor =
      notifications.length === limit ? notifications[notifications.length - 1].id : null;
    res.json({ notifications, nextCursor });
  }));

  r.post("/inbox/read", json, wrap(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const owner = requireOwner(body.owner, res);
    if (!owner) return;
    if (body.all === true) {
      return res.json({ updated: await repos.notifications.markAllRead(owner) });
    }
    const rawIds = Array.isArray(body.ids) ? body.ids : null;
    if (!rawIds || rawIds.length === 0 || rawIds.length > 500) {
      return res.status(400).json({ error: "pass ids (1-500) or all:true" });
    }
    const ids: number[] = [];
    for (const raw of rawIds) {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
        return res.status(400).json({ error: "ids must be positive integers" });
      }
      ids.push(raw);
    }
    return res.json({ updated: await repos.notifications.markRead(owner, ids) });
  }));

  // Clearing fired history is a RULE operation as much as an inbox one. A
  // one-shot rule disables itself when it fires, so it vanishes from the rules
  // table's live list while still counting against the 30-per-wallet cap: after
  // 30 fires the wallet could create nothing at all. Dismissing the fired row is
  // therefore what deletes the spent rule (v1's semantics, where the alert and
  // its notification were one object) — per row here, in bulk below.
  r.delete("/inbox/:id", wrap(async (req, res) => {
    const id = intOf(req.params.id);
    if (!id) return res.status(400).json({ error: "invalid notification id" });
    const owner = requireOwner(req.query.owner, res);
    if (!owner) return;
    const result = await repos.notifications.deleteForOwner(owner, id);
    if (!result.deleted) return res.status(404).json({ error: "notification not found" });
    return res.json(result);
  }));

  r.post("/inbox/clear", json, wrap(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const owner = requireOwner(body.owner, res);
    if (!owner) return;
    // Owner comes from the body the BFF stamps with the SESSION wallet; the
    // repository scopes both deletes to it, so this can only ever clear the
    // caller's own history and free the caller's own slots.
    const { notifications, rules } = await repos.notifications.clearForOwner(owner);
    return res.json({ deletedNotifications: notifications, deletedRules: rules });
  }));

  r.get("/unread-count", wrap(async (req, res) => {
    const owner = requireOwner(req.query.owner, res);
    if (!owner) return;
    res.json({ unread: await repos.notifications.unreadCount(owner) });
  }));

  // ------------------------------- channels ----------------------------------

  // Config-only capability, no owner: which external channels the UI may
  // offer. A channel absent here is absent in the UI, never shown disabled.
  // The bot username is public (it is in every t.me link); nothing else from
  // the channel config leaves this route.
  r.get("/channels", (_req, res) => {
    const telegram = deps.externalChannels?.TELEGRAM.available === true;
    const discord = deps.externalChannels?.DISCORD.available === true;
    res.json({
      telegram: { available: telegram, botUsername: telegram ? (config.telegramBotUsername ?? null) : null },
      discord: { available: discord },
    });
  });

  // -------------------------------- health -----------------------------------

  // Ops surface (spec §9): the evaluator's heartbeat, per-stream watermarks and
  // lag from explorer meta, plus the source live watermarks it clamps to, and
  // external-delivery COUNTS (contacts per channel, queued outbox rows) —
  // never a destination.
  r.get("/health", wrap(async (_req, res) => {
    const meta = deps.explorerMeta;
    const [
      swaps,
      launches,
      transfers,
      native,
      heartbeat,
      lagSwaps,
      lagLaunches,
      lagTransfers,
      lagNative,
      explorerLive,
    ] = await Promise.all([
      meta.getNumber(META_ALERTS_SWAPS_BLOCK),
      meta.getNumber(META_ALERTS_LAUNCHES_BLOCK),
      meta.getNumber(META_ALERTS_TRANSFERS_BLOCK),
      meta.getNumber(META_ALERTS_NATIVE_BLOCK),
      meta.getNumber(META_ALERTS_HEARTBEAT),
      meta.getNumber(`${META_ALERTS_LAG_PREFIX}swaps`),
      meta.getNumber(`${META_ALERTS_LAG_PREFIX}launches`),
      meta.getNumber(`${META_ALERTS_LAG_PREFIX}transfers`),
      meta.getNumber(`${META_ALERTS_LAG_PREFIX}native`),
      meta.getNumber(META_EXPLORER_LAST_BLOCK),
    ]);
    // Best-effort: the api role is DDL-free, so on a deploy that restarts it
    // before the explorer role has applied schema-alerts.sql the outbox table
    // may not exist yet — the counts read null rather than failing the probe.
    let channels: { contacts: { TELEGRAM: number; DISCORD: number }; outboxQueued: number } | null = null;
    try {
      const [contactsByChannel, outboxQueued] = await Promise.all([
        repos.contacts.countByChannel(),
        repos.outbox.countQueued(),
      ]);
      channels = {
        contacts: { TELEGRAM: contactsByChannel.TELEGRAM ?? 0, DISCORD: contactsByChannel.DISCORD ?? 0 },
        outboxQueued,
      };
    } catch (err) {
      log.warn("Alerts health: channel counts unavailable", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    res.json({
      enabled: config.enabled,
      heartbeat: heartbeat ?? null,
      watermarks: {
        swaps: swaps ?? null,
        launches: launches ?? null,
        transfers: transfers ?? null,
        native: native ?? null,
      },
      lag: {
        swaps: lagSwaps ?? null,
        launches: lagLaunches ?? null,
        transfers: lagTransfers ?? null,
        native: lagNative ?? null,
      },
      sources: {
        dexLive: (await deps.dexMeta.getNumber(META_DEX_LAST_BLOCK)) ?? null,
        explorerLive: explorerLive ?? null,
      },
      channels,
    });
  }));

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    log.error("Alerts request failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "internal error" });
  });

  return r;
}
