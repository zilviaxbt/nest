import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AlertFireOptions,
  AlertFireResult,
  IAlertsRepositories,
} from "../database/repositories/PgAlertsRepositories";
import { META_DEX_LAST_BLOCK } from "../indexer/dexLivePriority";
import { META_EXPLORER_LAST_BLOCK } from "../indexers/core";
import type { ILogger, TokenListingRow } from "../interfaces";
import { KNOWN_STABLECOIN_ADDRESSES, PriceService } from "../pricing";
import type {
  AlertNotification,
  AlertRule,
  AlertRuleState,
  AppConfig,
  Launch,
  NewAlertNotification,
  Pair,
  StoredNativeTransfer,
  StoredTokenTransfer,
  Swap,
  Token,
} from "../types";
import {
  AlertsEvaluator,
  CONDITION_LAUNCH_BY_DEPLOYER,
  CONDITION_LAUNCH_NAME_MATCH,
  CONDITION_TOKEN_PRICE_CROSS,
  CONDITION_TOKEN_WHALE_TRADE,
  CONDITION_WALLET_ANY_TX,
  FirePipeline,
  LAUNCH_ALERT_LAG_BLOCKS,
  META_ALERTS_HEARTBEAT,
  META_ALERTS_LAG_PREFIX,
  META_ALERTS_LAUNCHES_BLOCK,
  META_ALERTS_NATIVE_BLOCK,
  META_ALERTS_SWAPS_BLOCK,
  META_ALERTS_TRANSFERS_BLOCK,
} from "./AlertsEvaluator";
import { ChannelDispatcher, TelegramChannel } from "./channels";
import {
  CONDITION_TOKEN_PCT_MOVE,
  CONDITION_TOKEN_VOLUME,
  META_ALERTS_SNAPSHOT_TS,
} from "./SnapshotWatcher";

/**
 * The alerts correctness core (docs/nest-alerts-architecture.md §4), pinned
 * against in-memory fakes — no Postgres, no timers, `runOnce()` driven
 * directly. The fake IAlertsRepositories reproduces the storage contract the
 * Pg tests characterize (tx dedup, cooldown guard, one-shot self-disable), so
 * these tests exercise the evaluator/pipeline BEHAVIOR on top of it:
 *
 *  §4.1 forward-only watermarks, clamped to the source meta watermark — never
 *       table-max (AddressBackfiller writes ahead-of-watermark rows);
 *  §4.3 per-rule created_block floor;
 *  §4.2 (rule, tx_hash, log_index) dedup makes window re-evaluation idempotent;
 *  §4.6 cooldown skips + one-shot disables inside the fire;
 *  §4.5 crossings are transitions: arm silently, fire on side change only,
 *       NULL metric keeps state;
 *  §4.7 owner fires/min cap with the drop counter riding the next kept row;
 *  §5   WALLET_ANY_TX / TOKEN_WHALE_TRADE matching (side + minUsd boundary).
 */

const OWNER = "0xOwner0000000000000000000000000000000001";
const SENDER = "0xAaAa000000000000000000000000000000000002";
const RECIPIENT = "0xBbBb000000000000000000000000000000000003";
const WNATIVE = "0xWEth000000000000000000000000000000000009";
const TOKEN = "0xt0ken0000000000000000000000000000000000a";
const TOKEN2 = "0xt0ken0000000000000000000000000000000000c";
const PAIR = "0xpair00000000000000000000000000000000000b";
const PAIR2 = "0xpair00000000000000000000000000000000000d";
const DEPLOYER = "0xDep1000000000000000000000000000000000004";
/** Pons' real pool factory — so registry attribution (padName) resolves. */
const PAD_FACTORY = "0x0d1ebb179cdbca88d74c923c4255cb2b17474afd";

// -------------------------------- builders ----------------------------------

let ruleSeq = 0;
function rule(over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: ++ruleSeq,
    owner: OWNER,
    targetType: "WALLET",
    target: SENDER.toLowerCase(),
    condition: CONDITION_WALLET_ANY_TX,
    params: {},
    label: null,
    channels: ["INBOX"],
    enabled: true,
    oneShot: false,
    // 0 isolates each pin from cooldown suppression; the cooldown tests set it.
    cooldownSec: 0,
    createdAt: 0,
    updatedAt: 0,
    createdBlock: 0,
    lastFiredAt: null,
    fireCount: 0,
    ...over,
  };
}

let txSeq = 0;
function swap(over: Partial<Swap> & { block: number }): Swap {
  const txHash = over.txHash ?? `0xtx${String(++txSeq).padStart(4, "0")}`;
  return {
    id: `${over.block}-${over.logIndex ?? 0}`,
    pair: PAIR,
    ts: 1_000,
    logIndex: 0,
    sender: SENDER,
    recipient: RECIPIENT,
    amount0In: "0",
    amount1In: "0",
    amount0Out: "0",
    amount1Out: "0",
    price: null,
    priceUsd: null,
    amountNative: null,
    amountUsd: null,
    ...over,
    txHash,
  };
}

function pairRow(over: Partial<Pair> = {}): Pair {
  return {
    address: PAIR,
    token0: TOKEN,
    token1: WNATIVE,
    factory: "0xfactory",
    createdBlock: 0,
    reserve0: "0",
    reserve1: "0",
    version: "v2",
    sqrtPriceX96: null,
    feeTier: 3000,
    lastBlock: 0,
    lastTs: 0,
    ...over,
  };
}

function tokenTransfer(
  over: Partial<StoredTokenTransfer> & { blockNumber: number },
): StoredTokenTransfer {
  return {
    chainId: 1,
    txHash: `0xtt${String(++txSeq).padStart(4, "0")}`,
    logIndex: 0,
    ts: 1_000,
    token: TOKEN,
    from: SENDER,
    to: RECIPIENT,
    amount: "1000",
    decimals: 18,
    symbol: "TOK",
    name: "Token",
    isMint: 0,
    isBurn: 0,
    ...over,
  };
}

function nativeTransfer(
  over: Partial<StoredNativeTransfer> & { blockNumber: number },
): StoredNativeTransfer {
  return {
    txHash: `0xnt${String(++txSeq).padStart(4, "0")}`,
    ts: 1_000,
    from: SENDER,
    to: RECIPIENT,
    value: "1000000000000000000",
    isInternal: 0,
    ...over,
  };
}

function launchRow(over: Partial<Launch> & { block: number }): Launch {
  return {
    token: TOKEN,
    deployer: DEPLOYER,
    pool: PAIR,
    pairToken: WNATIVE,
    factory: PAD_FACTORY,
    ts: 1_000,
    txHash: `0xln${String(++txSeq).padStart(4, "0")}`,
    initialBuyAmount: "0",
    ...over,
  };
}

function tokenRow(over: Partial<Token> & { address: string }): Token {
  return {
    symbol: "TOK",
    name: "Token",
    decimals: 18,
    totalSupply: "0",
    firstSeenBlock: 1,
    ...over,
    address: over.address.toLowerCase(),
  };
}

/**
 * One token_listings row — the SNAPSHOT conditions' whole world. Note the key:
 * `address` IS the token address, the same string a TOKEN rule's target holds.
 */
function listing(over: Partial<TokenListingRow> & { address: string }): TokenListingRow {
  return {
    primaryPool: PAIR,
    volume24hUsd: 0,
    volume24hNative: 0,
    txns24h: 0,
    priceChange24h: 0,
    liquidityUsd: 0,
    liquidityNative: null,
    pairCount: 1,
    lastTs: 1_000,
    updatedAt: 1_000,
    ...over,
    address: over.address.toLowerCase(),
  };
}

function noopLogger(): ILogger {
  const leaf = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return { ...leaf, child: () => leaf } as never;
}

// --------------------------------- fakes ------------------------------------

/**
 * In-memory IAlertsRepositories honoring the fire() contract the Pg tests pin:
 * dedup row first (consumed even when the fire is then suppressed), enabled +
 * cooldown guard (`last_fired_at + cooldown_sec <= firedAt`), one-shot
 * self-disable, and fire bookkeeping bumped only on an actual fire.
 */
function fakeAlerts(rules: AlertRule[]) {
  const ruleById = new Map(rules.map((r) => [r.id, r]));
  const notifications: AlertNotification[] = [];
  const dedupKeys = new Set<string>();
  const states = new Map<number, AlertRuleState>();
  let nextNotificationId = 0;

  const repos = {
    rules: {
      findEnabledByTargets: async (targets: string[], conditions: string[]) => {
        const targetSet = new Set(targets.map((t) => t.toLowerCase()));
        return [...ruleById.values()].filter(
          (r) => r.enabled && targetSet.has(r.target) && conditions.includes(r.condition),
        );
      },
      findEnabledByConditions: async (conditions: string[], limit: number) =>
        [...ruleById.values()]
          .filter((r) => r.enabled && conditions.includes(r.condition))
          .sort((a, b) => a.id - b.id)
          .slice(0, limit),
      findEnabledGlobal: async (conditions: string[]) =>
        [...ruleById.values()].filter(
          (r) => r.enabled && r.targetType === "GLOBAL" && conditions.includes(r.condition),
        ),
    },
    ruleState: {
      get: async (ruleId: number) => states.get(ruleId),
      upsert: async (state: AlertRuleState) => {
        states.set(state.ruleId, { ...state });
      },
    },
    notifications: {
      fire: async (
        ruleId: number,
        notification: NewAlertNotification,
        opts?: AlertFireOptions,
      ): Promise<AlertFireResult> => {
        if (opts?.txHash !== undefined) {
          const key = `${ruleId}:${opts.txHash.toLowerCase()}:${opts.logIndex ?? 0}`;
          if (dedupKeys.has(key)) return { fired: false, reason: "duplicate" };
          dedupKeys.add(key);
        }
        const r = ruleById.get(ruleId);
        if (
          !r ||
          !r.enabled ||
          (r.lastFiredAt !== null && r.lastFiredAt + r.cooldownSec > notification.firedAt)
        ) {
          return { fired: false, reason: "suppressed" };
        }
        r.fireCount += 1;
        r.lastFiredAt = notification.firedAt;
        if (r.oneShot) r.enabled = false;
        const id = ++nextNotificationId;
        notifications.push({ ...notification, payload: { ...notification.payload }, id, read: false });
        return { fired: true, notificationId: id };
      },
    },
    contacts: {},
  } as unknown as IAlertsRepositories;

  return { repos, notifications, ruleById, states };
}

interface HarnessOptions {
  rules?: AlertRule[];
  swaps?: Swap[];
  pairs?: Pair[];
  launches?: Launch[];
  tokens?: Token[];
  tokenTransfers?: StoredTokenTransfer[];
  nativeTransfers?: StoredNativeTransfer[];
  listings?: TokenListingRow[];
  dexLive?: number;
  explorerLive?: number;
  batchBlocks?: number;
  snapshotPollMs?: number;
  /** The channel dispatcher; default: inbox-only, no external delivery. */
  dispatcher?: ChannelDispatcher;
  /** Judged-record probe backing the launch-fire deployer stamp. */
  outcomes?: {
    summaries?: Array<{ deployer: string; launches: number; active: number; inactive: number; collapsed: number }>;
    populations?: Map<string, { raw: number; judgeable: number }>;
  };
}

function harness(opts: HarnessOptions = {}) {
  const fakes = fakeAlerts(opts.rules ?? []);
  const meta = new Map<string, number>();
  const swapReads: Array<[number, number]> = [];
  const swaps = [...(opts.swaps ?? [])];
  const launches = [...(opts.launches ?? [])];
  const launchReads: Array<[number, number]> = [];
  const live = { dex: opts.dexLive, explorer: opts.explorerLive };
  const pairsByAddr = new Map((opts.pairs ?? []).map((p) => [p.address.toLowerCase(), p]));
  const tokensByAddr = new Map((opts.tokens ?? []).map((t) => [t.address.toLowerCase(), t]));
  const listings = new Map(
    (opts.listings ?? []).map((l) => [l.address.toLowerCase(), l] as const),
  );
  const listingReads: string[][] = [];
  let failNextSwapRead = false;
  let failNextLaunchRead = false;
  let failNextListingRead = false;
  let onSwapRead: (() => void) | undefined;

  const evaluator = new AlertsEvaluator(
    fakes.repos,
    {
      listByBlockRange: async (fromBlock: number, toBlock: number) => {
        if (failNextSwapRead) {
          failNextSwapRead = false;
          throw new Error("swaps store unavailable");
        }
        onSwapRead?.();
        swapReads.push([fromBlock, toBlock]);
        return swaps
          .filter((s) => s.block >= fromBlock && s.block <= toBlock)
          .sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
      },
    } as never,
    {
      getMany: async (addresses: string[]) => {
        const out = new Map<string, Pair>();
        for (const address of addresses) {
          const p = pairsByAddr.get(address.toLowerCase());
          if (p) out.set(address, p);
        }
        return out;
      },
    } as never,
    {
      listByBlockRange: async (fromBlock: number, toBlock: number) => {
        if (failNextLaunchRead) {
          failNextLaunchRead = false;
          throw new Error("launches store unavailable");
        }
        launchReads.push([fromBlock, toBlock]);
        return launches
          .filter((l) => l.block >= fromBlock && l.block <= toBlock)
          .sort((a, b) => a.block - b.block);
      },
    } as never,
    {
      getMany: async (addresses: string[]) => {
        const out = new Map<string, Token>();
        for (const address of addresses) {
          const t = tokensByAddr.get(address.toLowerCase());
          if (t) out.set(t.address, t);
        }
        return out;
      },
    } as never,
    // launchOutcomes — undefined exercises the predates-the-table path; the
    // stamp tests swap in a fake via the harness options.
    (opts.outcomes
      ? {
          summaryByDeployers: async () => opts.outcomes?.summaries ?? [],
          getMany: async () => new Map(),
          historyPopulationByDeployers: async () => opts.outcomes?.populations ?? new Map(),
        }
      : undefined) as never,
    {
      getMany: async (addresses: string[]) => {
        if (failNextListingRead) {
          failNextListingRead = false;
          throw new Error("token_listings unavailable");
        }
        listingReads.push([...addresses]);
        const out = new Map<string, TokenListingRow>();
        for (const address of addresses) {
          const row = listings.get(address.toLowerCase());
          if (row) out.set(row.address, row);
        }
        return out;
      },
    } as never,
    { getNumber: (key: string) => (key === META_DEX_LAST_BLOCK ? live.dex : undefined) } as never,
    {
      byBlockRange: async (fromBlock: number, toBlock: number) =>
        (opts.tokenTransfers ?? []).filter(
          (t) => t.blockNumber >= fromBlock && t.blockNumber <= toBlock,
        ),
    } as never,
    {
      byBlockRange: async (fromBlock: number, toBlock: number) =>
        (opts.nativeTransfers ?? []).filter(
          (t) => t.blockNumber >= fromBlock && t.blockNumber <= toBlock,
        ),
    } as never,
    // NFT sale/floor source: none in this harness — the NFT stream sees no
    // source watermark and stays inert, exactly the pre-NFT behavior.
    undefined,
    {
      getNumber: async (key: string) =>
        key === META_EXPLORER_LAST_BLOCK ? live.explorer : meta.get(key),
      setNumber: async (key: string, value: number) => {
        meta.set(key, value);
      },
    } as never,
    opts.dispatcher ?? new ChannelDispatcher([], noopLogger()),
    {
      alerts: {
        enabled: true,
        maxRulesPerOwner: 30,
        pollIntervalMs: 4_000,
        batchBlocks: opts.batchBlocks ?? 600,
        // 0 by default: every runOnce() drives a snapshot pass, so the level
        // tests step the metric explicitly instead of fighting a clock.
        snapshotPollMs: opts.snapshotPollMs ?? 0,
        cooldownFloorSec: 10,
        ownerFiresPerMin: 10,
        retentionPerOwner: 500,
        retentionDays: 30,
        emailEnabled: false,
        emailProviderUrl: undefined,
        emailProviderKey: undefined,
        smsEnabled: false,
        smsProviderUrl: undefined,
        smsProviderKey: undefined,
      },
      dex: { wrappedNative: WNATIVE },
    } as AppConfig,
    noopLogger(),
  );

  return {
    ...fakes,
    meta,
    swaps,
    swapReads,
    launches,
    launchReads,
    listingReads,
    setDexLive: (block: number) => {
      live.dex = block;
    },
    /** Rewrite one token's snapshot row between passes (undefined = delisted). */
    setListing: (address: string, row: Partial<TokenListingRow> | undefined) => {
      const key = address.toLowerCase();
      if (row === undefined) {
        listings.delete(key);
        return;
      }
      listings.set(key, { ...listing({ address: key }), ...row, address: key });
    },
    failNextSwapRead: () => {
      failNextSwapRead = true;
    },
    failNextLaunchRead: () => {
      failNextLaunchRead = true;
    },
    failNextListingRead: () => {
      failNextListingRead = true;
    },
    onSwapRead: (fn: () => void) => {
      onSwapRead = fn;
    },
    stop: () => evaluator.stop(),
    run: () => evaluator.runOnce(),
  };
}

// ---------------------------------- tests -----------------------------------

describe("AlertsEvaluator watermarks — forward-only (§4.1)", () => {
  it("arms each stream at the source's CURRENT watermark on first sight, evaluating nothing", async () => {
    // Rows exist behind (50) and AHEAD of (150) the live watermark — the
    // AddressBackfiller shape. Neither may fire on the arming pass.
    const h = harness({
      rules: [rule()],
      swaps: [swap({ block: 50 }), swap({ block: 150 })],
      dexLive: 100,
      explorerLive: 200,
    });
    await h.run();

    expect(h.swapReads).toEqual([]);
    expect(h.notifications).toEqual([]);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(100);
    expect(h.meta.get(META_ALERTS_TRANSFERS_BLOCK)).toBe(200);
    expect(h.meta.get(META_ALERTS_NATIVE_BLOCK)).toBe(200);
  });

  it("clamps the window ceiling to the source meta watermark, never table-max", async () => {
    // Table-max is 150 (ahead-of-watermark backfill row) but the source
    // watermark says 100 — there is nothing to evaluate yet.
    const h = harness({ rules: [rule()], swaps: [swap({ block: 150 })], dexLive: 100 });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.swapReads).toEqual([]);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(100);

    // The watermark passes 104: the window is [101, 104] — the row at 150
    // stays unevaluated until the SOURCE says so.
    h.setDexLive(104);
    await h.run();

    expect(h.swapReads).toEqual([[101, 104]]);
    expect(h.notifications).toEqual([]);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(104);
  });

  it("advances at most batchBlocks per pass, moving the watermark only after the window evaluates", async () => {
    const h = harness({
      rules: [rule()],
      swaps: [swap({ block: 105 }), swap({ block: 128 })],
      dexLive: 135,
      batchBlocks: 10,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);

    await h.run();
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(110);
    await h.run();
    await h.run();
    await h.run();
    await h.run(); // fully caught up — no further read

    expect(h.swapReads).toEqual([
      [101, 110],
      [111, 120],
      [121, 130],
      [131, 135],
    ]);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(135);
    expect(h.notifications.map((n) => n.blockNumber)).toEqual([105, 128]);
  });

  it("a failed stream leaves its watermark untouched and starves neither the other streams nor the heartbeat", async () => {
    const h = harness({
      rules: [rule()],
      swaps: [swap({ block: 105 })],
      tokenTransfers: [tokenTransfer({ blockNumber: 105 })],
      dexLive: 110,
      explorerLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    h.meta.set(META_ALERTS_TRANSFERS_BLOCK, 100);
    h.meta.set(META_ALERTS_NATIVE_BLOCK, 100);

    h.failNextSwapRead();
    await h.run(); // resolves — the failure is contained to the swaps stream

    // Swaps: watermark held for a clean retry, nothing fired, lag not guessed.
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(100);
    expect(h.meta.get(`${META_ALERTS_LAG_PREFIX}swaps`)).toBeUndefined();
    // The transfer streams still evaluated and the heartbeat still landed.
    expect(h.notifications.map((n) => n.payload.stream)).toEqual(["token_transfers"]);
    expect(h.meta.get(META_ALERTS_TRANSFERS_BLOCK)).toBe(110);
    expect(h.meta.get(META_ALERTS_NATIVE_BLOCK)).toBe(110);
    expect(h.meta.get(META_ALERTS_HEARTBEAT)).toBeDefined();

    await h.run(); // retry evaluates the SAME swaps window
    expect(h.swapReads).toEqual([[101, 110]]);
    expect(h.notifications).toHaveLength(2);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(110);
    expect(h.meta.get(`${META_ALERTS_LAG_PREFIX}swaps`)).toBe(0);
  });

  it("stop() mid-pass halts before the remaining streams and the heartbeat", async () => {
    const h = harness({
      rules: [rule()],
      swaps: [swap({ block: 105 })],
      tokenTransfers: [tokenTransfer({ blockNumber: 105 })],
      dexLive: 110,
      explorerLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    h.meta.set(META_ALERTS_TRANSFERS_BLOCK, 100);
    h.onSwapRead(() => void h.stop()); // stop lands while the swaps window evaluates

    await h.run();

    // The in-flight swaps window completes (watermark ordering is untouched),
    // but no further stream starts and the pass writes no heartbeat.
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(110);
    expect(h.meta.get(META_ALERTS_TRANSFERS_BLOCK)).toBe(100);
    expect(h.meta.get(META_ALERTS_HEARTBEAT)).toBeUndefined();
  });

  it("re-anchors down to a source watermark that regressed below ours instead of stalling", async () => {
    // Wiped/re-pointed source store: forward-only RELATIVE TO THE SOURCE.
    const h = harness({ rules: [rule()], swaps: [swap({ block: 105 })], dexLive: 40 });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.swapReads).toEqual([]);
    expect(h.notifications).toEqual([]);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(40);
  });
});

describe("per-rule created_block floor (§4.3)", () => {
  it("never fires on a block before the rule existed", async () => {
    const r = rule({ createdBlock: 105 });
    const h = harness({
      rules: [r],
      swaps: [swap({ block: 103 }), swap({ block: 107 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications.map((n) => n.blockNumber)).toEqual([107]);
    expect(r.fireCount).toBe(1);
  });

  it("is enforced in the pipeline itself, at the exact boundary", async () => {
    const r = rule({ createdBlock: 105 });
    const fakes = fakeAlerts([r]);
    const pipeline = new FirePipeline(
      fakes.repos,
      new ChannelDispatcher([], noopLogger()),
      10,
      noopLogger(),
    );

    expect(await pipeline.fire(r, { block: 104, firedAt: 1_000, payload: {} })).toBe(false);
    expect(await pipeline.fire(r, { block: 105, firedAt: 1_000, payload: {} })).toBe(true);
    expect(fakes.notifications).toHaveLength(1);
  });
});

describe("(rule, tx, log) dedup (§4.2)", () => {
  it("re-evaluating a window after a crash-before-advance cannot double-fire", async () => {
    const r = rule();
    const h = harness({
      rules: [r],
      // One tx, two swap logs — distinct events by design (per-log dedup keys).
      swaps: [
        swap({ block: 105, txHash: "0xsame", logIndex: 1 }),
        swap({ block: 105, txHash: "0xsame", logIndex: 2 }),
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();
    expect(h.notifications).toHaveLength(2);
    expect(r.fireCount).toBe(2);

    // Simulate the failure mode the watermark ordering allows: fires committed,
    // watermark write lost. The replayed window must be fully absorbed.
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(2);
    expect(r.fireCount).toBe(2);
  });
});

describe("cooldown and one-shot (§4.6)", () => {
  it("skips fires inside the cooldown and fires again at exactly the boundary", async () => {
    const r = rule({ cooldownSec: 60 });
    const h = harness({
      rules: [r],
      swaps: [
        swap({ block: 101, ts: 1_000 }),
        swap({ block: 102, ts: 1_030 }), // 1_000 + 60 > 1_030 — suppressed
        swap({ block: 103, ts: 1_060 }), // 1_000 + 60 <= 1_060 — fires
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications.map((n) => n.firedAt)).toEqual([1_000, 1_060]);
    expect(r.fireCount).toBe(2);
  });

  it("a one-shot rule disables itself with its first fire", async () => {
    const r = rule({ oneShot: true });
    const h = harness({
      rules: [r],
      swaps: [swap({ block: 101 }), swap({ block: 102 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(r.enabled).toBe(false);
    expect(r.fireCount).toBe(1);
  });
});

describe("TOKEN_PRICE_CROSS transitions (§4.5)", () => {
  const crossRule = (over: Partial<AlertRule> = {}) =>
    rule({
      targetType: "TOKEN",
      target: TOKEN,
      condition: CONDITION_TOKEN_PRICE_CROSS,
      params: { threshold: 10 },
      ...over,
    });

  it("arms silently on the first observation — state written, nothing fired", async () => {
    const r = crossRule();
    const h = harness({
      rules: [r],
      pairs: [pairRow()],
      swaps: [swap({ block: 101, priceUsd: 15 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toEqual([]);
    expect(h.states.get(r.id)).toMatchObject({ lastSide: "above", lastValue: 15 });
  });

  it("fires on side changes only, tracking every transition within a window", async () => {
    const r = crossRule();
    const h = harness({
      rules: [r],
      pairs: [pairRow()],
      swaps: [
        swap({ block: 101, priceUsd: 15 }), // arms above
        swap({ block: 102, priceUsd: 14 }), // same side — silent
        swap({ block: 103, priceUsd: 8 }), // above→below — fires
        swap({ block: 104, priceUsd: 9 }), // same side — silent
        swap({ block: 105, priceUsd: 12 }), // below→above — fires
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications.map((n) => n.payload.crossedTo)).toEqual(["below", "above"]);
    expect(h.states.get(r.id)).toMatchObject({ lastSide: "above", lastValue: 12 });
  });

  it("carries armed state across windows", async () => {
    const r = crossRule();
    const h = harness({
      rules: [r],
      pairs: [pairRow()],
      swaps: [swap({ block: 105, priceUsd: 15 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run(); // arms above, no fire
    expect(h.notifications).toEqual([]);

    h.swaps.push(swap({ block: 115, priceUsd: 8 }));
    h.setDexLive(120);
    await h.run();

    expect(h.notifications.map((n) => n.payload.crossedTo)).toEqual(["below"]);
  });

  it("a NULL price keeps prior state — no fire, no state rewrite", async () => {
    const r = crossRule();
    const h = harness({
      rules: [r],
      pairs: [pairRow()],
      swaps: [swap({ block: 105, priceUsd: null })],
      dexLive: 110,
    });
    h.states.set(r.id, { ruleId: r.id, lastValue: 15, lastSide: "above", aux: null, updatedAt: 7 });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toEqual([]);
    // updatedAt untouched proves the state row was not rewritten.
    expect(h.states.get(r.id)).toEqual({
      ruleId: r.id,
      lastValue: 15,
      lastSide: "above",
      aux: null,
      updatedAt: 7,
    });
  });

  it("direction filters the fire but state still tracks the unreported cross", async () => {
    const r = crossRule({ params: { threshold: 10, direction: "above" } });
    const h = harness({
      rules: [r],
      pairs: [pairRow()],
      swaps: [swap({ block: 105, priceUsd: 8 })],
      dexLive: 110,
    });
    h.states.set(r.id, { ruleId: r.id, lastValue: 15, lastSide: "above", aux: null, updatedAt: 0 });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run(); // above→below: filtered by direction, but state must follow

    expect(h.notifications).toEqual([]);
    expect(h.states.get(r.id)).toMatchObject({ lastSide: "below" });

    h.swaps.push(swap({ block: 115, priceUsd: 12 }));
    h.setDexLive(120);
    await h.run(); // below→above: matches the direction — fires

    expect(h.notifications.map((n) => n.payload.crossedTo)).toEqual(["above"]);
  });

  it("prices the pair's BASE token only — watching the quote (wrapped native) sees nothing", async () => {
    // PAIR2 has token0 = wrapped native, so its base is token1 (TOKEN2).
    const quoteRule = crossRule({ target: WNATIVE.toLowerCase() });
    const baseRule = crossRule({ target: TOKEN2 });
    const h = harness({
      rules: [quoteRule, baseRule],
      pairs: [pairRow({ address: PAIR2, token0: WNATIVE, token1: TOKEN2 })],
      swaps: [
        swap({ block: 101, pair: PAIR2, priceUsd: 5 }),
        swap({ block: 102, pair: PAIR2, priceUsd: 15 }),
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications.map((n) => n.ruleId)).toEqual([baseRule.id]);
    expect(h.notifications[0].payload).toMatchObject({ token: TOKEN2, crossedTo: "above" });
    expect(h.states.get(quoteRule.id)).toBeUndefined(); // never armed — swap price is not its price
  });

  it("the created_block floor gates ARMING too", async () => {
    const r = crossRule({ createdBlock: 106 });
    const h = harness({
      rules: [r],
      pairs: [pairRow()],
      swaps: [swap({ block: 103, priceUsd: 15 }), swap({ block: 107, priceUsd: 8 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    // Block 103 predates the rule: it must not arm, so 107 arms silently
    // instead of reading as an above→below crossing.
    expect(h.notifications).toEqual([]);
    expect(h.states.get(r.id)).toMatchObject({ lastSide: "below", lastValue: 8 });
  });
});

describe("owner fire cap (§4.7)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps fires per rolling minute; the drop count rides the next kept row's payload", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const r = rule();
    const fakes = fakeAlerts([r]);
    const pipeline = new FirePipeline(
      fakes.repos,
      new ChannelDispatcher([], noopLogger()),
      2,
      noopLogger(),
    );
    const fire = (tx: string, firedAt: number) =>
      pipeline.fire(r, { block: 200, firedAt, txHash: tx, logIndex: 0, payload: { tx } });

    expect(await fire("0xa", 1_000)).toBe(true);
    expect(await fire("0xb", 1_001)).toBe(true);
    expect(await fire("0xc", 1_002)).toBe(false); // capped — dropped, counted
    expect(await fire("0xd", 1_003)).toBe(false);
    expect(fakes.notifications).toHaveLength(2);
    expect(fakes.notifications[1].payload.rateLimitDropped).toBeUndefined();

    // The rolling window expires: the next kept row carries the drop count…
    vi.setSystemTime(1_000_000 + 61_000);
    expect(await fire("0xe", 1_070)).toBe(true);
    expect(fakes.notifications[2].payload).toMatchObject({ tx: "0xe", rateLimitDropped: 2 });

    // …exactly once.
    expect(await fire("0xf", 1_071)).toBe(true);
    expect(fakes.notifications[3].payload.rateLimitDropped).toBeUndefined();
  });

  it("sweep() clears an expired window's pending drop count with it (bounded memory)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const r = rule();
    const fakes = fakeAlerts([r]);
    const pipeline = new FirePipeline(
      fakes.repos,
      new ChannelDispatcher([], noopLogger()),
      1,
      noopLogger(),
    );
    const fire = (tx: string, firedAt: number) =>
      pipeline.fire(r, { block: 200, firedAt, txHash: tx, logIndex: 0, payload: {} });

    expect(await fire("0xa", 1_000)).toBe(true);
    expect(await fire("0xb", 1_001)).toBe(false); // capped — dropped, counted

    // The window expires and a sweep runs before any kept row could carry the
    // count: the drop is forgotten alongside the window, never leaked.
    vi.setSystemTime(1_000_000 + 61_000);
    pipeline.sweep();
    expect(await fire("0xc", 1_070)).toBe(true);
    expect(fakes.notifications[1].payload.rateLimitDropped).toBeUndefined();
  });
});

describe("WALLET_ANY_TX matching (§5)", () => {
  it("matches sender AND recipient on the swaps stream, case-insensitively", async () => {
    const senderRule = rule();
    const recipientRule = rule({ target: RECIPIENT.toLowerCase() });
    const h = harness({
      rules: [senderRule, recipientRule],
      swaps: [swap({ block: 105 })], // row addresses stay checksummed
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(2);
    const byRule = new Map(h.notifications.map((n) => [n.ruleId, n.payload]));
    expect(byRule.get(senderRule.id)).toMatchObject({
      stream: "swaps",
      wallet: SENDER.toLowerCase(),
      direction: "sender",
    });
    expect(byRule.get(recipientRule.id)).toMatchObject({
      wallet: RECIPIENT.toLowerCase(),
      direction: "recipient",
    });
  });

  it("a self-transfer (sender == recipient) fires once, not twice", async () => {
    const h = harness({
      rules: [rule()],
      swaps: [swap({ block: 105, recipient: SENDER })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
  });

  it("matches token_transfers with in/out direction", async () => {
    const outRule = rule();
    const inRule = rule({ target: RECIPIENT.toLowerCase() });
    const h = harness({
      rules: [outRule, inRule],
      tokenTransfers: [tokenTransfer({ blockNumber: 105 })],
      explorerLive: 110,
    });
    h.meta.set(META_ALERTS_TRANSFERS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(2);
    const byRule = new Map(h.notifications.map((n) => [n.ruleId, n.payload]));
    expect(byRule.get(outRule.id)).toMatchObject({
      stream: "token_transfers",
      direction: "out",
      token: TOKEN,
    });
    expect(byRule.get(inRule.id)).toMatchObject({ direction: "in" });
    expect(h.meta.get(META_ALERTS_TRANSFERS_BLOCK)).toBe(110);
  });

  it("matches native_transfers, deduped by tx alone (log_index defaults to 0)", async () => {
    const r = rule();
    const h = harness({
      rules: [r],
      nativeTransfers: [nativeTransfer({ blockNumber: 105 })],
      explorerLive: 110,
    });
    h.meta.set(META_ALERTS_NATIVE_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      stream: "native_transfers",
      direction: "out",
    });

    // Replay the window: the whole-tx dedup key absorbs it.
    h.meta.set(META_ALERTS_NATIVE_BLOCK, 100);
    await h.run();
    expect(h.notifications).toHaveLength(1);
  });
});

describe("TOKEN_WHALE_TRADE matching (§5)", () => {
  const whaleRule = (over: Partial<AlertRule> = {}) =>
    rule({
      targetType: "TOKEN",
      target: TOKEN,
      condition: CONDITION_TOKEN_WHALE_TRADE,
      params: { minUsd: 1_000 },
      ...over,
    });
  // TOKEN is token0, so token0 leaving the pool is a buy of the watched token.
  const buySwap = (over: Partial<Swap> & { block: number }) =>
    swap({ amount0Out: "5", amount1In: "1", ...over });

  it("fires at exactly minUsd and stays silent below it or on a NULL amount", async () => {
    const h = harness({
      rules: [whaleRule()],
      pairs: [pairRow()],
      swaps: [
        buySwap({ block: 101, amountUsd: 999.99 }),
        buySwap({ block: 102, amountUsd: 1_000 }), // boundary is inclusive
        buySwap({ block: 103, amountUsd: null }),
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      stream: "swaps",
      token: TOKEN,
      side: "buy",
      amountUsd: 1_000,
    });
  });

  it("external delivery: one contact lookup at the END of the pass, replayed fires age-gated", async () => {
    const nowSec = 2_000_000;
    const lookups: string[][] = [];
    const enqueued: Array<{ notificationId?: number | null; channel: string }> = [];
    const outbox = {
      enqueue: async (item: { notificationId?: number | null; channel: string }) => {
        enqueued.push(item);
        return enqueued.length;
      },
    };
    const contact = {
      owner: OWNER,
      channel: "TELEGRAM" as const,
      destination: "42",
      destinationHash: "h",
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
    };
    const dispatcher = new ChannelDispatcher(
      [new TelegramChannel(outbox, { externalMaxAgeSec: 600 } as never, () => nowSec * 1000)],
      noopLogger(),
      {
        contacts: {
          listActiveByOwners: async (owners: readonly string[]) => {
            // Nothing is enqueued before the pass's single lookup.
            expect(enqueued).toHaveLength(0);
            lookups.push([...owners]);
            return [contact];
          },
        },
        maxAgeSec: 600,
        nowMs: () => nowSec * 1000,
      },
    );
    const h = harness({
      rules: [whaleRule()],
      pairs: [pairRow()],
      swaps: [
        // A replayed fire from days ago, then a live one.
        buySwap({ block: 101, amountUsd: 5_000, ts: nowSec - 86_400 }),
        buySwap({ block: 102, amountUsd: 5_000, ts: nowSec - 30 }),
      ],
      dexLive: 110,
      dispatcher,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    // Both fires are inbox rows; only the live one goes external.
    expect(h.notifications).toHaveLength(2);
    expect(lookups).toEqual([[OWNER]]);
    expect(enqueued).toEqual([
      { notificationId: h.notifications[1].id, owner: OWNER, channel: "TELEGRAM", kind: "fire", now: nowSec },
    ]);
    expect(dispatcher.stats()).toMatchObject({ ageGated: 1, queued: 1, lookups: 1 });
  });

  it("side is relative to the watched token — one swap is a buy of one side and a sell of the other", async () => {
    const buyRule = whaleRule({ params: { minUsd: 1_000, side: "buy" } });
    const sellRule = whaleRule({ params: { minUsd: 1_000, side: "sell" } });
    // Watching the OTHER side of the same pair: token0 out means token1 flowed
    // INTO the pool, i.e. a sell of token1.
    const quoteSellRule = whaleRule({
      target: WNATIVE.toLowerCase(),
      params: { minUsd: 1_000, side: "sell" },
    });
    const h = harness({
      rules: [buyRule, sellRule, quoteSellRule],
      pairs: [pairRow()],
      swaps: [buySwap({ block: 105, amountUsd: 5_000 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    const byRule = new Map(h.notifications.map((n) => [n.ruleId, n.payload]));
    expect(byRule.has(sellRule.id)).toBe(false); // buy of token0 ≠ its sell filter
    expect(byRule.get(buyRule.id)).toMatchObject({ token: TOKEN, side: "buy" });
    expect(byRule.get(quoteSellRule.id)).toMatchObject({
      token: WNATIVE.toLowerCase(),
      side: "sell",
    });
  });

  it("skips a rule with malformed minUsd instead of guessing a threshold", async () => {
    // Number(undefined) is NaN — a guessed 0 would fire on every swap.
    const h = harness({
      rules: [whaleRule({ params: {} })],
      pairs: [pairRow()],
      swaps: [buySwap({ block: 105, amountUsd: 1_000_000_000 })],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications).toEqual([]);
  });
});

describe("snapshot conditions — level with re-arm (§4.5)", () => {
  const pctRule = (over: Partial<AlertRule> = {}) =>
    rule({
      targetType: "TOKEN",
      target: TOKEN,
      condition: CONDITION_TOKEN_PCT_MOVE,
      params: { percent: 25 },
      ...over,
    });
  const volRule = (over: Partial<AlertRule> = {}) =>
    rule({
      targetType: "TOKEN",
      target: TOKEN,
      condition: CONDITION_TOKEN_VOLUME,
      params: { minUsd: 50_000 },
      ...over,
    });

  it("ARMS AND FIRES when the first observation already satisfies the threshold", async () => {
    // THE DEFAULT CASE, not an edge: a user watching a token that shows "+90%"
    // asks to hear about a 25% move, and v1 answered on the next payload.
    // Waiting for the metric to fall out and come back reads as a broken
    // feature — on a 24h rollup that could be days away, or never.
    const r = pctRule();
    const h = harness({
      rules: [r],
      listings: [listing({ address: TOKEN, priceChange24h: 90 })],
    });
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      metric: "pct_move_24h",
      value: 90,
      threshold: 25,
    });
    expect(h.states.get(r.id)?.lastSide).toBe("satisfied");
  });

  it("volume does the same — the picked token is usually already over the number", async () => {
    const h = harness({
      rules: [volRule()],
      listings: [listing({ address: TOKEN, volume24hUsd: 1_200_000 })],
    });
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      metric: "volume_24h_usd",
      value: 1_200_000,
      threshold: 50_000,
    });
  });

  it("having fired on arming, it does NOT re-fire while the metric merely stays satisfied", async () => {
    // The stored side is what makes arm-and-fire safe: without it this would
    // deliver a notification every snapshot pass (~30s) for as long as the
    // token stayed over its threshold.
    const r = volRule();
    const h = harness({
      rules: [r],
      listings: [listing({ address: TOKEN, volume24hUsd: 1_200_000 })],
    });
    await h.run();
    await h.run();
    h.setListing(TOKEN, { volume24hUsd: 3_000_000 }); // higher, still satisfied
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.states.get(r.id)?.lastValue).toBe(3_000_000);

    // It re-arms on the way out (silently) and fires again on re-entry.
    h.setListing(TOKEN, { volume24hUsd: 100 });
    await h.run();
    expect(h.notifications).toHaveLength(1);
    h.setListing(TOKEN, { volume24hUsd: 80_000 });
    await h.run();
    expect(h.notifications).toHaveLength(2);
  });

  it("an UNSATISFIED first observation still arms silently", async () => {
    const r = pctRule();
    const h = harness({
      rules: [r],
      listings: [listing({ address: TOKEN, priceChange24h: 4 })],
    });
    await h.run();

    expect(h.notifications).toEqual([]);
    expect(h.states.get(r.id)?.lastSide).toBe("unsatisfied");
  });

  it("fires on the transition INTO satisfied and never repeats while it stays there", async () => {
    const r = pctRule();
    const h = harness({
      rules: [r],
      listings: [listing({ address: TOKEN, priceChange24h: 4 })],
    });
    await h.run(); // arm: unsatisfied
    expect(h.notifications).toEqual([]);

    h.setListing(TOKEN, { priceChange24h: 31 });
    await h.run(); // crosses in — the one fire
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      stream: "token_listings",
      token: TOKEN,
      metric: "pct_move_24h",
      value: 31,
      changePct: 31,
      threshold: 25,
    });

    // Still satisfied — identical value, then a HIGHER value. Neither re-fires;
    // this is the whole reason the side is stored.
    await h.run();
    h.setListing(TOKEN, { priceChange24h: 88 });
    await h.run();
    expect(h.notifications).toHaveLength(1);
    expect(h.states.get(r.id)?.lastValue).toBe(88);
  });

  it("re-arms once the metric leaves the satisfied state, and fires again on re-entry", async () => {
    const h = harness({
      rules: [volRule()],
      listings: [listing({ address: TOKEN, volume24hUsd: 10_000 })],
    });
    await h.run(); // arm: unsatisfied

    h.setListing(TOKEN, { volume24hUsd: 120_000 });
    await h.run(); // fire 1
    h.setListing(TOKEN, { volume24hUsd: 9_000 });
    await h.run(); // falls out — re-arms, does NOT fire on the way down
    expect(h.notifications).toHaveLength(1);

    h.setListing(TOKEN, { volume24hUsd: 60_000 });
    await h.run(); // fire 2
    expect(h.notifications).toHaveLength(2);
    expect(h.notifications[1].payload).toMatchObject({
      metric: "volume_24h_usd",
      value: 60_000,
      threshold: 50_000,
    });
  });

  it("treats the threshold as inclusive — exactly at the level is satisfied", async () => {
    const h = harness({
      rules: [volRule()],
      listings: [listing({ address: TOKEN, volume24hUsd: 49_999.99 })],
    });
    await h.run(); // arm just under

    h.setListing(TOKEN, { volume24hUsd: 50_000 });
    await h.run();
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({ value: 50_000 });
  });

  it("matches the ABSOLUTE 24h move — a dump is a move", async () => {
    const h = harness({
      rules: [pctRule()],
      listings: [listing({ address: TOKEN, priceChange24h: -2 })],
    });
    await h.run(); // arm: |-2| < 25

    h.setListing(TOKEN, { priceChange24h: -40 });
    await h.run();
    expect(h.notifications).toHaveLength(1);
    // `value` is what matched (the absolute move); `changePct` keeps the sign.
    expect(h.notifications[0].payload).toMatchObject({ value: 40, changePct: -40 });
  });

  it("a NULL metric or a missing row keeps the prior state and never fires", async () => {
    const r = pctRule();
    const h = harness({
      rules: [r],
      listings: [listing({ address: TOKEN, priceChange24h: 1 })],
    });
    await h.run(); // arm: unsatisfied

    // price_change_24h is nullable (a token with no 24h-ago price).
    h.setListing(TOKEN, { priceChange24h: null });
    await h.run();
    expect(h.notifications).toEqual([]);
    expect(h.states.get(r.id)?.lastSide).toBe("unsatisfied");
    expect(h.states.get(r.id)?.lastValue).toBe(1); // untouched, not zeroed

    h.setListing(TOKEN, { priceChange24h: 30 });
    await h.run();
    expect(h.notifications).toHaveLength(1);

    // Now the sharp one: a gap while SATISFIED must not re-arm the rule, or
    // the token coming back would hand the owner a duplicate fire.
    h.setListing(TOKEN, undefined); // delisted — no row at all
    await h.run();
    h.setListing(TOKEN, { priceChange24h: 35 });
    await h.run();
    expect(h.notifications).toHaveLength(1);
  });

  it("skips a rule whose stored threshold is unusable instead of guessing", async () => {
    // A 0/absent threshold read as 0 would make every token permanently satisfied.
    const h = harness({
      rules: [pctRule({ params: {} }), volRule({ params: { minUsd: "50000" } })],
      listings: [listing({ address: TOKEN, priceChange24h: 90, volume24hUsd: 9e9 })],
    });
    await h.run();
    await h.run();

    expect(h.notifications).toEqual([]);
    expect(h.states.size).toBe(0);
  });

  it("reads the metric table ONCE per pass, keyed by the rules' token addresses", async () => {
    const h = harness({
      rules: [pctRule(), volRule(), pctRule({ target: TOKEN2 })],
      listings: [listing({ address: TOKEN }), listing({ address: TOKEN2 })],
    });
    await h.run();

    expect(h.listingReads).toHaveLength(1);
    expect([...new Set(h.listingReads[0])].sort()).toEqual([TOKEN, TOKEN2].sort());
  });

  it("does not disturb the event streams: their watermarks advance on their own cadence and through its failures", async () => {
    const h = harness({
      rules: [rule(), volRule()],
      swaps: [swap({ block: 105 })],
      tokenTransfers: [tokenTransfer({ blockNumber: 106 })],
      nativeTransfers: [nativeTransfer({ blockNumber: 107 })],
      listings: [listing({ address: TOKEN, volume24hUsd: 120_000 })],
      dexLive: 110,
      explorerLive: 110,
      // A real interval: the snapshot pass is NOT tied to the stream cadence.
      snapshotPollMs: 60_000,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    h.meta.set(META_ALERTS_TRANSFERS_BLOCK, 100);
    h.meta.set(META_ALERTS_NATIVE_BLOCK, 100);

    // Pass 1: token_listings is down. The streams must not notice.
    h.failNextListingRead();
    await h.run();
    expect(h.listingReads).toEqual([]);
    expect(h.meta.get(META_ALERTS_SNAPSHOT_TS)).toBeUndefined();
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(110);
    expect(h.meta.get(META_ALERTS_TRANSFERS_BLOCK)).toBe(110);
    expect(h.meta.get(META_ALERTS_NATIVE_BLOCK)).toBe(110);
    expect(h.meta.get(META_ALERTS_HEARTBEAT)).toBeGreaterThan(0);
    // All three wallet fires landed regardless.
    expect(h.notifications).toHaveLength(3);

    // Pass 2: the failure did not consume the interval — it retries at once
    // (lastSnapshotAt advances only on success), and the rule arms AND fires,
    // its token already being over the threshold.
    h.setDexLive(120);
    await h.run();
    expect(h.listingReads).toHaveLength(1);
    expect(h.notifications).toHaveLength(4);
    expect(h.meta.get(META_ALERTS_SNAPSHOT_TS)).toBeGreaterThan(0);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(120);

    // Pass 3: inside the snapshot interval now, so no second read — while the
    // streams keep advancing at their own, much tighter, cadence.
    h.setDexLive(130);
    await h.run();
    expect(h.listingReads).toHaveLength(1);
    expect(h.meta.get(META_ALERTS_SWAPS_BLOCK)).toBe(130);
  });

  it("copies the rule's display name onto the fire, so the inbox never falls back to hex", async () => {
    // The inbox is read WITHOUT a rule join, and a spent one-shot rule can be
    // deleted out from under its own history — so the name is copied, not
    // looked up. A rule with no label carries no key at all: readers show the
    // address rather than an empty string posing as a name.
    const named = volRule({ label: "CASHCAT / WETH" });
    const anonymous = volRule({ target: TOKEN2 });
    const h = harness({
      rules: [named, anonymous],
      listings: [
        listing({ address: TOKEN, volume24hUsd: 120_000 }),
        listing({ address: TOKEN2, volume24hUsd: 120_000 }),
      ],
    });
    await h.run();

    const byRule = new Map(h.notifications.map((n) => [n.ruleId, n.payload]));
    expect(byRule.get(named.id)).toMatchObject({ label: "CASHCAT / WETH", token: TOKEN });
    expect(byRule.get(anonymous.id)).not.toHaveProperty("label");
  });

  it("stamps snapshot fires with the current head, so the per-rule floor holds", async () => {
    const h = harness({
      rules: [volRule({ createdBlock: 500 })],
      listings: [listing({ address: TOKEN, volume24hUsd: 1_000 })],
      dexLive: 900,
    });
    await h.run(); // arm

    h.setListing(TOKEN, { volume24hUsd: 90_000 });
    await h.run();
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].blockNumber).toBe(900);
  });
});

describe("launch alerts (§launch-alerts)", () => {
  const nameRule = (over: Partial<AlertRule> = {}) =>
    rule({
      targetType: "GLOBAL",
      target: "",
      condition: CONDITION_LAUNCH_NAME_MATCH,
      params: { pattern: "moon", matchOn: "both" },
      ...over,
    });
  const deployerRule = (over: Partial<AlertRule> = {}) =>
    rule({
      targetType: "WALLET",
      target: DEPLOYER.toLowerCase(),
      condition: CONDITION_LAUNCH_BY_DEPLOYER,
      params: {},
      ...over,
    });
  /** The dexLive that exposes launch blocks up to `ceiling` to the LAGGED stream. */
  const liveFor = (ceiling: number) => ceiling + LAUNCH_ALERT_LAG_BLOCKS;

  it("a name rule is GLOBAL and matches a case-insensitive SUBSTRING of the resolved name", async () => {
    const r = nameRule({ params: { pattern: "MOON" } }); // matchOn defaults to both
    const h = harness({
      rules: [r],
      launches: [launchRow({ block: 105 })],
      tokens: [tokenRow({ address: TOKEN, name: "Super Mooncat", symbol: "SMC" })],
      dexLive: liveFor(110),
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      stream: "launches",
      token: TOKEN,
      tokenName: "Super Mooncat",
      tokenSymbol: "SMC",
      deployer: DEPLOYER.toLowerCase(),
      padName: "Pons", // registry attribution by the launch's pool factory
      pattern: "MOON",
      matchedOn: "name",
    });
    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(110);

    // Replaying the window (crash-before-advance) is absorbed by the whole-tx
    // dedup key — launches carry no log_index, same shape as native transfers.
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();
    expect(h.notifications).toHaveLength(1);
  });

  it("a deployer rule is a WALLET rule on the deployer address and needs no metadata", async () => {
    const r = deployerRule();
    const h = harness({
      rules: [r],
      // No token row at all — deployer-kind rules evaluate regardless.
      launches: [launchRow({ block: 105 })],
      dexLive: liveFor(110),
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].ruleId).toBe(r.id);
    expect(h.notifications[0].payload).toMatchObject({
      stream: "launches",
      token: TOKEN,
      deployer: DEPLOYER.toLowerCase(),
      padName: "Pons",
    });
    expect(h.notifications[0].payload).not.toHaveProperty("pattern");
  });

  it("stamps the deployer's judged record into the fire AT FIRE TIME", async () => {
    const r = deployerRule();
    const h = harness({
      rules: [r],
      // ts = now: a real fire is about a seconds-old launch, which is not yet
      // judgeable itself — so the full judgeable population stays the denominator.
      launches: [launchRow({ block: 105, ts: Math.floor(Date.now() / 1000) })],
      dexLive: liveFor(110),
      outcomes: {
        // 4 judged priors (1 collapsed), 5 judgeable, 6 raw — the fresh own
        // token is unscored, so nothing is subtracted from the buckets.
        summaries: [
          { deployer: DEPLOYER.toLowerCase(), launches: 4, active: 3, inactive: 0, collapsed: 1 },
        ],
        populations: new Map([[DEPLOYER.toLowerCase(), { raw: 7, judgeable: 5 }]]),
      },
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).toMatchObject({
      deployerTier: "mixed",
      deployerJudged: 4,
      deployerActive: 3,
      deployerCollapsed: 1,
      deployerTotalPrior: 5,
      deployerRawPrior: 6,
    });
  });

  it("an unknown record stamps NOTHING — the fire never carries a guess", async () => {
    const r = deployerRule();
    const h = harness({
      rules: [r],
      launches: [launchRow({ block: 105 })],
      dexLive: liveFor(110),
      // No outcomes store at all (predates the table).
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].payload).not.toHaveProperty("deployerTier");
    expect(h.notifications[0].payload).not.toHaveProperty("deployerCollapsed");
  });

  it("a GLOBAL tier rule fires on a matching judged record and stamps the matched tier", async () => {
    const r = rule({
      condition: "LAUNCH_BY_DEPLOYER_TIER",
      targetType: "GLOBAL",
      target: "",
      params: { tiers: ["high-risk", "mixed"] },
    });
    const h = harness({
      rules: [r],
      launches: [launchRow({ block: 105, ts: Math.floor(Date.now() / 1000) })],
      dexLive: liveFor(110),
      outcomes: {
        // 5 judged priors, 4 collapsed vs 1 active -> high-risk.
        summaries: [
          { deployer: DEPLOYER.toLowerCase(), launches: 5, active: 1, inactive: 0, collapsed: 4 },
        ],
        populations: new Map([[DEPLOYER.toLowerCase(), { raw: 8, judgeable: 6 }]]),
      },
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].ruleId).toBe(r.id);
    expect(h.notifications[0].payload).toMatchObject({
      matchedTier: "high-risk",
      deployerCollapsed: 4,
    });
  });

  it("a tier rule NEVER fires without a probe, and partial-clean never fires 'established'", async () => {
    const est = rule({
      condition: "LAUNCH_BY_DEPLOYER_TIER",
      targetType: "GLOBAL",
      target: "",
      params: { tiers: ["established"] },
    });
    // No outcomes store at all: no probe, no fire — an unproven record pages nobody.
    const noProbe = harness({
      rules: [est],
      launches: [launchRow({ block: 105 })],
      dexLive: liveFor(110),
    });
    noProbe.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await noProbe.run();
    expect(noProbe.notifications).toHaveLength(0);

    // Probe present but coverage incomplete: partial clean must not page.
    const partial = harness({
      rules: [rule({ condition: "LAUNCH_BY_DEPLOYER_TIER",
      targetType: "GLOBAL", target: "", params: { tiers: ["established"] } })],
      launches: [launchRow({ block: 105, ts: Math.floor(Date.now() / 1000) })],
      dexLive: liveFor(110),
      outcomes: {
        summaries: [
          { deployer: DEPLOYER.toLowerCase(), launches: 2, active: 2, inactive: 0, collapsed: 0 },
        ],
        populations: new Map([[DEPLOYER.toLowerCase(), { raw: 41, judgeable: 40 }]]),
      },
    });
    partial.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await partial.run();
    expect(partial.notifications).toHaveLength(0);
  });

  it("matchOn restricts which resolved field the pattern may hit", async () => {
    const symbolOnly = nameRule({ params: { pattern: "moon", matchOn: "symbol" } });
    const nameOnly = nameRule({ params: { pattern: "smc", matchOn: "name" } });
    const both = nameRule({ params: { pattern: "smc", matchOn: "both" } });
    const h = harness({
      rules: [symbolOnly, nameOnly, both],
      launches: [launchRow({ block: 105 })],
      tokens: [tokenRow({ address: TOKEN, name: "Mooncat", symbol: "SMC" })],
      dexLive: liveFor(110),
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    // "moon" lives in the NAME only; "smc" lives in the SYMBOL only.
    expect(h.notifications.map((n) => n.ruleId)).toEqual([both.id]);
    expect(h.notifications[0].payload).toMatchObject({ matchedOn: "symbol" });
  });

  it("UNRESOLVED metadata is an honest miss for name rules — deployer rules still fire", async () => {
    const nr = nameRule({ params: { pattern: "0x" } }); // would hit every placeholder shape
    const dr = deployerRule();
    const missing = launchRow({ block: 105, token: TOKEN });
    const dtoFallback = launchRow({ block: 106, token: TOKEN2 });
    const shortFallback = launchRow({
      block: 107,
      token: "0xfeed00000000000000000000000000000000cafe",
    });
    const h = harness({
      rules: [nr, dr],
      launches: [missing, dtoFallback, shortFallback],
      tokens: [
        // The documented placeholder shapes: name = address / symbol =
        // address.slice(0, 8), and the shortened 0x1234…abcd form.
        tokenRow({ address: TOKEN2, name: TOKEN2, symbol: TOKEN2.slice(0, 8) }),
        tokenRow({
          address: "0xfeed00000000000000000000000000000000cafe",
          name: "0xfeed…cafe",
          symbol: "0xfeed…cafe",
        }),
      ],
      dexLive: liveFor(110),
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    // The name rule matched NOTHING (three unresolved launches); the deployer
    // rule fired for all three.
    expect(h.notifications.map((n) => n.ruleId)).toEqual([dr.id, dr.id, dr.id]);
    // The window still completed and advanced — an honest miss, not a stall.
    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(110);
  });

  it("the pattern is a literal substring — regex metacharacters mean themselves", async () => {
    const h = harness({
      rules: [nameRule({ params: { pattern: ".*" } })],
      launches: [launchRow({ block: 105 })],
      tokens: [tokenRow({ address: TOKEN, name: "Mooncat", symbol: "MOON" })],
      dexLive: liveFor(110),
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    // A regex ".*" would match every launch; the literal substring matches none.
    expect(h.notifications).toEqual([]);
  });

  it("skips a malformed (empty) pattern and an empty deployer instead of matching everything", async () => {
    const h = harness({
      rules: [deployerRule(), nameRule({ params: { pattern: "   " } })],
      // Synthesized launch whose tx sender never resolved.
      launches: [launchRow({ block: 105, deployer: "" })],
      tokens: [tokenRow({ address: TOKEN, name: "Mooncat", symbol: "MOON" })],
      dexLive: liveFor(110),
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.notifications).toEqual([]);
    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(110);
  });

  it("clamps the window ceiling to dexLive minus LAUNCH_ALERT_LAG_BLOCKS — the metadata lag", async () => {
    const h = harness({
      rules: [deployerRule()],
      launches: [launchRow({ block: 150 }), launchRow({ block: 950, token: TOKEN2 })],
      dexLive: 1_000, // lagged ceiling: 400
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    await h.run();

    expect(h.launchReads).toEqual([[101, 400]]);
    expect(h.notifications.map((n) => n.blockNumber)).toEqual([150]);
    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(400);
    expect(h.meta.get(`${META_ALERTS_LAG_PREFIX}launches`)).toBe(0);
  });

  it("arms at the LAGGED head on first sight, evaluating nothing", async () => {
    const h = harness({
      rules: [deployerRule()],
      launches: [launchRow({ block: 100 })],
      dexLive: 1_000,
    });
    await h.run();

    expect(h.launchReads).toEqual([]);
    expect(h.notifications).toEqual([]);
    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(1_000 - LAUNCH_ALERT_LAG_BLOCKS);
  });

  it("a failed launch read leaves the watermark for a clean retry and starves nothing else", async () => {
    const h = harness({
      rules: [deployerRule()],
      launches: [launchRow({ block: 105 })],
      dexLive: liveFor(110),
      explorerLive: 110,
    });
    h.meta.set(META_ALERTS_LAUNCHES_BLOCK, 100);
    h.failNextLaunchRead();
    await h.run();

    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(100);
    expect(h.meta.get(`${META_ALERTS_LAG_PREFIX}launches`)).toBeUndefined();
    expect(h.notifications).toEqual([]);
    expect(h.meta.get(META_ALERTS_HEARTBEAT)).toBeDefined();

    await h.run(); // retry evaluates the SAME window
    expect(h.launchReads).toEqual([[101, 110]]);
    expect(h.notifications).toHaveLength(1);
    expect(h.meta.get(META_ALERTS_LAUNCHES_BLOCK)).toBe(110);
    expect(h.meta.get(`${META_ALERTS_LAG_PREFIX}launches`)).toBe(0);
  });
});

/**
 * TOKEN_PRICE_CROSS reads price_usd of pools whose BASE is the target, and a
 * non-native pool's base is token0. A pool quoted in a stablecoin known by
 * address now carries price_usd where the stable is token1 (pricing design
 * a1), so those pools feed the rule; where the stable is token0 it is the
 * base itself and the pool carries none. Swaps here are valued by the real
 * PriceService, so the test covers the valuation and the evaluator together.
 */
describe("TOKEN_PRICE_CROSS on pools quoted in a stablecoin known by address", () => {
  const USDG = KNOWN_STABLECOIN_ADDRESSES[0];
  const X = "0x1234000000000000000000000000000000000000"; // token0 of X/USDG: the base
  const Y = "0x7abc000000000000000000000000000000000000"; // token1 of USDG/Y, whose base is USDG
  const XU = "0xpxu0000000000000000000000000000000000000";
  const UY = "0xpuy0000000000000000000000000000000000000";
  const E18 = 10n ** 18n;
  const E6 = 10n ** 6n;
  const xu = pairRow({
    address: XU,
    token0: X,
    token1: USDG,
    reserve0: (10_000n * E18).toString(),
    reserve1: (25_000n * E6).toString(),
  });
  const uy = pairRow({
    address: UY,
    token0: USDG,
    token1: Y,
    reserve0: (25_000n * E6).toString(),
    reserve1: (5_000n * E18).toString(),
  });
  const tokens = new Map([
    [X, tokenRow({ address: X, symbol: "XXX", decimals: 18 })],
    [USDG, tokenRow({ address: USDG, symbol: "USDG", decimals: 6 })],
    [Y, tokenRow({ address: Y, symbol: "YYY", decimals: 18 })],
  ]);
  /** No native/USD reference at all: a stable-quoted USD price does not need one. */
  const prices = new PriceService(
    { listStableCounterparties: async () => [], listByToken: async () => [] } as never,
    { get: async (address: string) => tokens.get(address) } as never,
    { wrappedNative: WNATIVE, stablecoins: [], trustedFactories: [], minLiquidityNative: 0 } as never,
  );
  async function valued(p: Pair, block: number, legs: [bigint, bigint, bigint, bigint]): Promise<Swap> {
    const [amount0In, amount1In, amount0Out, amount1Out] = legs.map(String) as [string, string, string, string];
    const v = await prices.valueSwap(p, amount0In, amount1In, amount0Out, amount1Out);
    return swap({ block, pair: p.address, amount0In, amount1In, amount0Out, amount1Out, ...v });
  }
  const crossRule = (target: string, threshold: number) =>
    rule({ targetType: "TOKEN", target, condition: CONDITION_TOKEN_PRICE_CROSS, params: { threshold } });

  it("fires from a pool whose stable is token1: its price_usd is the base token's USD price", async () => {
    const r = crossRule(X, 2);
    const h = harness({
      rules: [r],
      pairs: [xu],
      swaps: [
        await valued(xu, 101, [0n, 250n * E6, 100n * E18, 0n]), // 2.5: arms above
        await valued(xu, 102, [100n * E18, 0n, 0n, 150n * E6]), // 1.5: crosses below
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.notifications.map((n) => n.payload.crossedTo)).toEqual(["below"]);
    expect(h.notifications[0].payload).toMatchObject({ token: X, pair: XU, priceUsd: 1.5 });
  });

  it("is not fed by a pool whose stable is token0: its base is the stable and it carries no price_usd", async () => {
    const forY = crossRule(Y, 0.1);
    const forUsdg = crossRule(USDG, 0.5);
    const h = harness({
      rules: [forY, forUsdg],
      pairs: [uy],
      swaps: [
        await valued(uy, 101, [0n, 20n * E18, 100n * E6, 0n]),
        await valued(uy, 102, [100n * E6, 0n, 0n, 20n * E18]),
      ],
      dexLive: 110,
    });
    h.meta.set(META_ALERTS_SWAPS_BLOCK, 100);
    await h.run();

    expect(h.swaps.map((s) => [s.priceUsd, s.amountUsd])).toEqual([
      [null, 100],
      [null, 100],
    ]);
    expect(h.notifications).toEqual([]);
    expect(h.states.get(forY.id)).toBeUndefined();
    expect(h.states.get(forUsdg.id)).toBeUndefined();
  });
});
