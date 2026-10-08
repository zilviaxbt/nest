/**
 * Chain state from SIGNED differences against two references — the node's
 * executed head H (eth_syncing on the PRIMARY client, never the failover
 * wrapper) and the consensus tip T — never max(0, head − watermark): a node
 * behind the chain (09-15, 09-25) and a watermark above the node (09-30) must
 * both be representable. Each state carries one sentence that alerts, the
 * dashboard and the warroom all reuse, so the three cannot contradict.
 *
 * Pure: no I/O, no clock reads (every function takes `nowMs`), no mutation of
 * inputs. Evaluation order inside each derive function IS the precedence.
 */
import type { SyncStatus } from "../interfaces";
import { INGEST_STALL_MIN_GAP_BLOCKS, INGEST_STALL_MS } from "./ingestOutcome";
import type {
  ChainTone,
  GapLedgerMetrics,
  GapLedgerState,
  NodeSyncMetrics,
  NodeSyncState,
  PipelineState,
  PipelineSyncMetrics,
  ReplayGateMetrics,
  SourceRoleMetrics,
  SourceState,
} from "./types";

/* -------------------------------------------------------------- thresholds */

/** Head-timestamp age past which the node's head is stale. Must equal MetricsService's CHAIN_HEAD_STALE_SEC. */
export const NODE_HEAD_STALE_SEC = 300;
/** A stale head whose executed block has not moved for this long is a stopped node. */
export const NODE_FROZEN_MS = 3 * 60_000;
/** Both probes failing for longer than this is an unreachable node. */
export const NODE_UNREACHABLE_MS = 60_000;
/** T − H above this (eth_syncing an object, H moving) is a node re-executing history. */
export const NODE_CATCHING_UP_BLOCKS = 1_000;
/** Chain rate assumed until two tip samples exist (Robinhood Chain runs ~10 blk/s). */
export const DEFAULT_CHAIN_BLOCKS_PER_SEC = 10;
/** Slack above the confirmations depth before a pipeline counts as behind its source. */
export const PIPELINE_TOLERANCE_EXTRA_BLOCKS = 5;
/**
 * A tail that commits once per poll sits up to one poll of source blocks
 * below c at the instant W is read, plus the poll's own fetch and commit
 * time; the tolerance on both sides of the source adds this many polls of
 * source advance.
 */
export const PIPELINE_TOLERANCE_POLLS = 2;
/**
 * H and T are probe samples (one per NODE_SYNC_TTL_MS) and the fallback head
 * a 5s-cached read, while W is read fresh every build, so each head is
 * projected to the build instant at its measured rate. Past this age a
 * sample is projected no further, and a tip or fallback head that old is
 * stale: it never stands in as a role's source head.
 */
export const HEAD_SAMPLE_MAX_AGE_MS = NODE_UNREACHABLE_MS;
/** The latest-interval head rate needs two samples at least this far apart. */
export const HEAD_RATE_MIN_SPAN_MS = 10_000;
/**
 * A tail commits only up to (its source head − c), so one that committed
 * this recently is reading a head at or above W + c and cannot be parked,
 * whatever the projected head says (the projection is a guess until the
 * node's rate is measured, and a breaker can recover onto a lagging node
 * mid-poll). The parked verdict waits this long after the last live commit.
 */
export const PARKED_COMMIT_GRACE_MS = 30_000;
/** A replay chunk this recent means the ledger is draining. */
export const GAP_DRAINING_WINDOW_MS = 5 * 60_000;
/** No replay chunk for this long, with nothing holding it, means the replayer is not running. */
export const GAP_IDLE_MS = 10 * 60_000;
/** The block-axis timeline never zooms tighter than this. */
export const TIMELINE_MIN_SPAN_BLOCKS = 100_000;
/** (ts, H, T) ring: 40 samples at the 15s probe cadence = 10 minutes. */
export const CHAIN_SAMPLE_MAX = 40;
export const CHAIN_SAMPLE_WINDOW_MS = 10 * 60_000;
/** A slope needs samples at least this far apart, or one noisy pair reads as a rate. */
export const RATE_MIN_SPAN_MS = 15_000;
/** Ledger drain slope looks back this far over metrics history. */
export const DRAIN_SLOPE_WINDOW_MS = 60 * 60_000;

/* -------------------------------------------------------------- formatting */

/** 71981746 → "71,981,746". */
export function fmtBlocks(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** Signed block delta: "+24,744" / "-4,893,516" / "0". */
export function fmtSigned(n: number): string {
  const r = Math.round(n);
  if (r > 0) return `+${fmtBlocks(r)}`;
  if (r < 0) return `-${fmtBlocks(-r)}`;
  return "0";
}

/** "5d 17h" / "4h 12m" / "7m" / "45s". */
export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s >= 86_400) return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3_600)}h`;
  if (s >= 3_600) return `${Math.floor(s / 3_600)}h ${Math.floor((s % 3_600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}

/** Blocks per second for copy: one decimal ("45.8"). */
export function fmtPerSec(n: number): string {
  return n.toFixed(1);
}

/** Blocks per minute for copy: whole numbers at or above 1, one decimal below. */
export function fmtPerMin(n: number): string {
  return n >= 1 ? String(Math.round(n)) : n.toFixed(1);
}

/** "2026-10-02 13:21Z". */
export function fmtUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

/** "22:15Z" within a day of `nowMs`, the full date otherwise. */
export function fmtClock(ms: number, nowMs: number): string {
  if (Math.abs(nowMs - ms) < 86_400_000) return `${new Date(ms).toISOString().slice(11, 16)}Z`;
  return fmtUtc(ms);
}

function ago(ms: number, nowMs: number): string {
  return `${fmtDuration((nowMs - ms) / 1000)} ago`;
}

function joinParts(parts: ReadonlyArray<string | null>): string | null {
  const kept = parts.filter((p): p is string => p !== null && p !== "");
  return kept.length > 0 ? kept.join(" · ") : null;
}

/* ------------------------------------------------------ rates, slopes, ETA */

/** One (time, executed head, tip) reading from the node probe. */
export interface ChainSample {
  at: number;
  head: number;
  /** null when the tip was not known at that sample. */
  tip: number | null;
}

/** Append a sample, keeping at most `max` samples no older than `windowMs`, oldest first. */
export function appendChainSample(
  ring: readonly ChainSample[],
  sample: ChainSample,
  max: number = CHAIN_SAMPLE_MAX,
  windowMs: number = CHAIN_SAMPLE_WINDOW_MS,
): ChainSample[] {
  const cutoff = sample.at - windowMs;
  const kept = ring.filter((s) => s.at >= cutoff && s.at < sample.at);
  kept.push(sample);
  return kept.slice(-Math.max(1, max));
}

/**
 * Least-squares slope of (ms, value) points, in value per SECOND. null with
 * fewer than two points or when they span less than `minSpanMs`.
 */
export function slopePerSec(
  points: ReadonlyArray<readonly [number, number]>,
  minSpanMs: number = RATE_MIN_SPAN_MS,
): number | null {
  if (points.length < 2) return null;
  let tMin = Infinity;
  let tMax = -Infinity;
  for (const [t] of points) {
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  if (!(tMax - tMin >= minSpanMs)) return null;
  // Centre both axes on the first point: block numbers near 1e8 squared would
  // otherwise eat the precision the slope needs.
  const [t0, v0] = points[0];
  let sx = 0;
  let sy = 0;
  for (const [t, v] of points) {
    sx += (t - t0) / 1000;
    sy += v - v0;
  }
  const mx = sx / points.length;
  const my = sy / points.length;
  let sxy = 0;
  let sxx = 0;
  for (const [t, v] of points) {
    const dx = (t - t0) / 1000 - mx;
    sxy += dx * (v - v0 - my);
    sxx += dx * dx;
  }
  return sxx > 0 ? sxy / sxx : null;
}

/** Executed-head rate (blk/s) over the sample ring. */
export function execRate(ring: readonly ChainSample[]): number | null {
  return slopePerSec(ring.map((s) => [s.at, s.head] as const));
}

/** Tip rate (blk/s) over the samples that knew the tip. */
export function tipRate(ring: readonly ChainSample[]): number | null {
  const pts: Array<readonly [number, number]> = [];
  for (const s of ring) if (s.tip !== null) pts.push([s.at, s.tip]);
  return slopePerSec(pts);
}

/**
 * H's advance over the latest probe interval (blk/s, never negative): the
 * newest sample against the newest one at least HEAD_RATE_MIN_SPAN_MS older.
 * Unlike the 10-minute slope it reads 0 one probe after the node halts, so a
 * projection never credits a stopped node with blocks it did not execute.
 */
export function latestHeadRate(ring: readonly ChainSample[]): number | null {
  const last = ring[ring.length - 1];
  if (!last) return null;
  for (let k = ring.length - 2; k >= 0; k--) {
    const span = last.at - ring[k].at;
    if (span >= HEAD_RATE_MIN_SPAN_MS) return Math.max(0, (last.head - ring[k].head) / (span / 1000));
  }
  return null;
}

/** `value` read at `readAt`, advanced at `perSec` to `nowMs` (at most HEAD_SAMPLE_MAX_AGE_MS of advance). */
export function projectHead(value: number, readAt: number | null, perSec: number, nowMs: number): number {
  if (readAt === null || !(perSec > 0)) return value;
  const ageMs = Math.min(Math.max(0, nowMs - readAt), HEAD_SAMPLE_MAX_AGE_MS);
  return Math.round(value + (perSec * ageMs) / 1000);
}

/**
 * Ledger drain rate in blocks/MIN from (ms, pendingBlocks) points over the last
 * `windowMs` — positive while the ledger shrinks. New gaps minted inside the
 * window make it negative; callers treat ≤ 0 as "not measurably draining".
 */
export function drainRatePerMin(
  points: ReadonlyArray<readonly [number, number]>,
  nowMs: number,
  windowMs: number = DRAIN_SLOPE_WINDOW_MS,
): number | null {
  const slope = slopePerSec(points.filter(([t]) => t >= nowMs - windowMs && t <= nowMs));
  return slope === null ? null : -slope * 60;
}

/** Seconds to cover `remaining` at `ratePerSec`; 0 when nothing remains, null when not closing. */
export function etaSec(remaining: number, ratePerSec: number | null): number | null {
  if (!(remaining > 0)) return remaining <= 0 ? 0 : null;
  if (ratePerSec === null || !(ratePerSec > 0)) return null;
  return remaining / ratePerSec;
}

/* -------------------------------------------------------------------- node */

export interface NodeStateInput {
  nowMs: number;
  /** Latest eth_syncing answer on the PRIMARY client: object, false, or null (failed / unparseable). */
  sync: SyncStatus | false | null;
  /** Latest eth_blockNumber on the primary, null when it failed. */
  blockNumber: number | null;
  /** When the latest probe ran (unix ms), null before the first. */
  sampledAt: number | null;
  /** Since when BOTH calls have failed (unix ms); null when the latest probe got any answer. */
  failingSince: number | null;
  /** Newest answered head and when it was read. */
  lastGood: { head: number; at: number } | null;
  /** Unix seconds of the executed head's block. */
  headTs: number | null;
  /** How long H has been unchanged (OutcomeStallTracker.observeCounter), null when H is unknown. */
  headUnchangedMs: number | null;
  execBlocksPerSec: number | null;
  /** Tip slope; null applies DEFAULT_CHAIN_BLOCKS_PER_SEC. */
  chainBlocksPerSec: number | null;
  /** Must already be scrubbed of endpoint URLs. */
  probeError: string | null;
}

/**
 * Node state. Precedence: unknown (bootstrap: nothing answered yet and not yet
 * failing long enough to call it unreachable) → unreachable → frozen →
 * catching-up → following.
 *
 * The tip T: executionSyncTarget − messageOffset while eth_syncing is an
 * object; H when the node reports synced and its head is fresh; null when the
 * node reports synced with a STALE head — the 09-15 node said `false` for five
 * days, and calling its own head the tip is exactly the lie this replaces.
 */
export function deriveNodeState(i: NodeStateInput): NodeSyncMetrics {
  const now = i.nowMs;
  const sync = i.sync === false || i.sync === null ? null : i.sync;
  const syncing = i.sync === null ? null : i.sync !== false;
  const answered = sync !== null || i.blockNumber !== null;
  const head = sync !== null ? sync.blockNum : i.blockNumber ?? i.lastGood?.head ?? null;
  const headAgeSec = i.headTs !== null ? Math.max(0, now / 1000 - i.headTs) : null;
  const headStale = headAgeSec !== null && headAgeSec > NODE_HEAD_STALE_SEC;
  const messageOffset = sync !== null ? sync.messageOfLastBlock - sync.blockNum : null;

  let tip: number | null = null;
  if (sync !== null) tip = sync.executionSyncTarget - (messageOffset ?? 0);
  else if (answered && head !== null && !headStale) tip = head;

  const behindTip = tip !== null && head !== null ? tip - head : null;
  const exec = i.execBlocksPerSec;
  const chain = i.chainBlocksPerSec ?? DEFAULT_CHAIN_BLOCKS_PER_SEC;
  const net = exec !== null ? exec - chain : null;
  const eta = behindTip !== null ? etaSec(behindTip, net) : null;
  const failingMs = i.failingSince !== null ? Math.max(0, now - i.failingSince) : null;
  const unreachable = failingMs !== null && failingMs > NODE_UNREACHABLE_MS;
  const unchanged = i.headUnchangedMs;

  let state: NodeSyncState;
  let sentence: string;
  let numbers: string | null;
  if (!unreachable && !answered && i.lastGood === null) {
    state = "unknown";
    sentence = "Node sync state not sampled yet.";
    numbers = null;
  } else if (unreachable) {
    state = "unreachable";
    sentence =
      `Node is not answering RPC (for ${fmtDuration((failingMs ?? 0) / 1000)}). ` +
      "Roles whose breaker tripped are on the fallback — see Sources.";
    numbers = i.lastGood
      ? `last good head ${fmtBlocks(i.lastGood.head)}, ${ago(i.lastGood.at, now)}`
      : null;
  } else if (headStale && unchanged !== null && unchanged >= NODE_FROZEN_MS) {
    state = "frozen";
    sentence =
      `Node has stopped: its newest block is ${fmtDuration(headAgeSec ?? 0)} old and the ` +
      `executed head has not moved for ${fmtDuration(unchanged / 1000)}.`;
    numbers = head !== null ? `head ${fmtBlocks(head)} · executing 0 blk/s` : null;
  } else if (
    sync !== null &&
    behindTip !== null &&
    behindTip > NODE_CATCHING_UP_BLOCKS &&
    unchanged !== null &&
    unchanged < NODE_FROZEN_MS
  ) {
    state = "catching-up";
    sentence = "Node is re-executing history after a halt — not yet at the tip.";
    const base = `executed ${fmtBlocks(head ?? 0)} · tip ${fmtBlocks(tip ?? 0)} · ${fmtBlocks(behindTip)} behind`;
    if (exec === null) {
      // Owner-ruling default copy: the rate needs two samples 15s apart.
      numbers = `${base} · execution rate not measured yet`;
    } else if (net !== null && net > 0 && eta !== null) {
      numbers =
        `${base} · +${fmtPerSec(exec)} blk/s (chain +${fmtPerSec(chain)}) · ` +
        `ETA ${fmtDuration(eta)} → ${fmtUtc(now + eta * 1000)}`;
    } else {
      numbers =
        `${base} · not closing on the tip (executing ${fmtPerSec(exec)} blk/s, ` +
        `chain advances ${fmtPerSec(chain)} blk/s)`;
    }
  } else {
    state = "following";
    sentence = "Following the chain.";
    numbers =
      head === null
        ? null
        : headAgeSec !== null
          ? `head ${fmtBlocks(head)} · ${fmtDuration(headAgeSec)} old`
          : `head ${fmtBlocks(head)}`;
  }

  return {
    state,
    sentence,
    numbers,
    syncing,
    executedHead: head,
    consensusTip: tip,
    tipRaw: sync !== null ? sync.consensusMaxMessageCount : null,
    tipKnown: sync !== null,
    messageOffset,
    behindTip,
    headTs: i.headTs,
    headAgeSec,
    execBlocksPerSec: exec,
    chainBlocksPerSec: chain,
    netBlocksPerSec: net,
    etaToTipSec: eta,
    sampledAt: i.sampledAt,
    probeError: i.probeError,
  };
}

/* --------------------------------------------------------------- pipelines */

export interface PipelineStateInput {
  id: "dex" | "explorer";
  nowMs: number;
  /** W — the pipeline's live watermark. */
  watermark: number | null;
  node: Pick<
    NodeSyncMetrics,
    | "state"
    | "executedHead"
    | "consensusTip"
    | "tipKnown"
    | "headAgeSec"
    | "execBlocksPerSec"
    | "chainBlocksPerSec"
  >;
  /** This role's breaker mode; null (no record) reads as primary. */
  sourceMode: "primary" | "fallback" | null;
  /**
   * The fallback's own head, when this process reads it (its own breaker is
   * on the fallback) or the failover record carries it. Absent or stale, a
   * fresh T stands in; with neither the source head is unknown.
   */
  fallbackHead?: number | null;
  /**
   * When each head reference was read, so it can be projected to `nowMs`
   * (see HEAD_SAMPLE_MAX_AGE_MS). Omitted, every head is taken as read now.
   */
  reads?: {
    /** When H was last answered (unix ms). */
    headAt: number | null;
    /** When T was last derived from an answer (unix ms). */
    tipAt: number | null;
    /** latestHeadRate over the probe ring; null while unmeasured. */
    headBlocksPerSec: number | null;
    /** When `fallbackHead` was read (unix ms). */
    fallbackHeadAt?: number | null;
  };
  /** The tail's poll interval (ms); 0 / omitted adds no poll allowance to the tolerance. */
  pollIntervalMs?: number;
  confirmations: number;
  /** Explorer only: false when the ingestion engine is switched off. */
  coreIndexerEnabled?: boolean;
  /** How long the LIVE commit counter has sat frozen (OutcomeStallTracker), null when unknown. */
  commitStalledMs: number | null;
  /** Live-tail commit rate (DEX: live meter; explorer: blocks_flushed outcome counter). */
  committedBlocksPerMin: number | null;
  lastCommitAt: number | null;
  /** The role's last breaker trip, for the parked sentence. The reason must already be scrubbed. */
  lastFailoverAt: number | null;
  lastFailoverReason: string | null;
}

/**
 * Pipeline state. Precedence: unknown → off → parked-above-node → stalled →
 * catching-up → waiting-on-node → live. Parked beats stalled (nothing exists
 * to ingest); stalled beats everything below it (a frozen counter with blocks
 * available is never excused by a lagging node). Waiting-on-node is arithmetic
 * on the source: T − S beyond tolerance, or — when the source is the node — a
 * stale head, which proves newer blocks exist even when no tip is known.
 *
 * W is read fresh on every build while H, T and the fallback head are
 * samples (see HEAD_SAMPLE_MAX_AGE_MS), so each head is projected to `nowMs`
 * first — H at its latest-interval rate while the node is following or
 * catching up, T and the fallback head at the chain rate — and the tolerance
 * on both sides of the source adds PIPELINE_TOLERANCE_POLLS polls of source
 * advance. sourceHead, vsNode, vsTip and vsSource are all as of `nowMs`.
 * Parked also needs no live commit within PARKED_COMMIT_GRACE_MS.
 */
export function derivePipelineState(i: PipelineStateInput): PipelineSyncMetrics {
  const now = i.nowMs;
  const role = i.id === "dex" ? "indexer" : "explorer";
  const kindWord = i.id === "dex" ? "DEX" : "explorer";
  const reads = i.reads ?? null;
  const chainRate = i.node.chainBlocksPerSec ?? DEFAULT_CHAIN_BLOCKS_PER_SEC;
  const moving = i.node.state === "following" || i.node.state === "catching-up";
  const headRate = moving ? (reads?.headBlocksPerSec ?? i.node.execBlocksPerSec ?? chainRate) : 0;
  const H0 = i.node.executedHead;
  const H = H0 !== null ? projectHead(H0, reads?.headAt ?? null, headRate, now) : null;
  // With no progress object T is H itself (tipKnown false) and moves with it.
  const tipAt = reads?.tipAt ?? null;
  const T0 = i.node.consensusTip;
  const T = T0 !== null ? projectHead(T0, tipAt, i.node.tipKnown ? chainRate : headRate, now) : null;
  const tipFresh =
    T !== null && i.node.state !== "unreachable" && (tipAt === null || now - tipAt <= HEAD_SAMPLE_MAX_AGE_MS);
  const fbAt = reads?.fallbackHeadAt ?? null;
  const fb = i.fallbackHead ?? null;
  const fbFresh = fb !== null && (fbAt === null || now - fbAt <= HEAD_SAMPLE_MAX_AGE_MS);
  const onFallback = i.sourceMode === "fallback";
  const S = !onFallback ? H : fbFresh ? projectHead(fb, fbAt, chainRate, now) : tipFresh ? T : null;
  const sourceKind: PipelineSyncMetrics["sourceKind"] = S === null ? null : onFallback ? "fallback" : "node";
  const W = i.watermark;
  const sourceRate = onFallback ? chainRate : headRate;
  const pollAllowance = Math.ceil(
    (sourceRate * Math.max(0, i.pollIntervalMs ?? 0) * PIPELINE_TOLERANCE_POLLS) / 1000,
  );
  const tol = i.confirmations + PIPELINE_TOLERANCE_EXTRA_BLOCKS + pollAllowance;
  const vsNode = W !== null && H !== null ? H - W : null;
  const vsTip = W !== null && T !== null ? T - W : null;
  const vsSource = W !== null && S !== null ? Math.max(0, S - W) : null;
  const rate = i.committedBlocksPerMin;

  const out: PipelineSyncMetrics = {
    id: i.id,
    role,
    state: "unknown",
    sentence: "Watermark or head not available.",
    numbers: null,
    watermark: W,
    sourceHead: S,
    sourceKind,
    vsNode,
    vsTip,
    vsSource,
    committedBlocksPerMin: rate,
    lastCommitAt: i.lastCommitAt,
    resumesAtBlock: null,
    resumeEtaSec: null,
    parkedSince: null,
    parkedReason: null,
  };
  const lastCommit = i.lastCommitAt !== null ? `last commit ${ago(i.lastCommitAt, now)}` : null;
  const genericNumbers = (): string | null =>
    joinParts([
      W !== null ? `wm ${fmtBlocks(W)}` : null,
      vsNode !== null ? `vs node ${fmtSigned(vsNode)}` : null,
      vsTip !== null ? `vs tip ${fmtSigned(vsTip)}` : null,
      rate !== null ? `${fmtPerMin(rate)} blk/min` : null,
      lastCommit,
    ]);

  if (W === null || S === null) return out;

  if (i.id === "explorer" && i.coreIndexerEnabled === false) {
    return { ...out, state: "off", sentence: "Explorer ingestion engine is off.", numbers: genericNumbers() };
  }

  const behindSource = S - W;
  const sourceName = sourceKind === "fallback" ? "the fallback" : "the node";

  const committedRecently = i.lastCommitAt !== null && now - i.lastCommitAt <= PARKED_COMMIT_GRACE_MS;
  if (W > S + i.confirmations + pollAllowance && !committedRecently) {
    const ahead = W - S;
    const exec = i.node.execBlocksPerSec;
    const resumeEta = sourceKind === "node" && H !== null && exec !== null && exec > 0 ? (W - H) / exec : null;
    const notExecuting = i.node.state === "frozen" || (exec !== null && exec <= 0);
    let sentence =
      sourceKind === "node"
        ? `Parked — watermark is ${fmtBlocks(ahead)} blocks AHEAD of the node's executed head`
        : `Parked — watermark is ${fmtBlocks(ahead)} blocks AHEAD of the fallback's head`;
    if (i.lastFailoverAt !== null || i.lastFailoverReason !== null) {
      sentence +=
        ` (set${i.lastFailoverAt !== null ? ` at ${fmtClock(i.lastFailoverAt, now)}` : ""} while on the fallback` +
        `${i.lastFailoverReason !== null ? `: ${i.lastFailoverReason}` : ""})`;
    }
    sentence +=
      sourceKind === "node"
        ? `. No new ${kindWord} rows until the node executes past ${fmtBlocks(W)}`
        : `. No new ${kindWord} rows until the fallback passes ${fmtBlocks(W)}`;
    if (resumeEta !== null) sentence += ` — ETA ${fmtDuration(resumeEta)}.`;
    else if (notExecuting && sourceKind === "node") sentence += " — the node is not executing.";
    else sentence += ".";
    return {
      ...out,
      state: "parked-above-node",
      sentence,
      numbers: joinParts([vsTip !== null ? `vs tip ${fmtSigned(vsTip)}` : null, lastCommit]),
      resumesAtBlock: W + 1,
      resumeEtaSec: resumeEta,
      parkedSince: i.lastFailoverAt,
      parkedReason: i.lastFailoverReason,
    };
  }

  if (
    behindSource > INGEST_STALL_MIN_GAP_BLOCKS &&
    i.commitStalledMs !== null &&
    i.commitStalledMs >= INGEST_STALL_MS
  ) {
    return {
      ...out,
      state: "stalled",
      sentence:
        `Stalled — ${fmtBlocks(behindSource)} blocks are available from its source and nothing ` +
        `has been committed for ${fmtDuration(i.commitStalledMs / 1000)}.`,
      numbers: genericNumbers(),
    };
  }

  if (behindSource > tol) {
    // The source keeps moving while the pipeline closes on it: the node at its
    // execution rate (or the chain rate when that is unmeasured), the fallback
    // at the chain rate.
    const sourceAdvance =
      sourceKind === "node"
        ? (i.node.execBlocksPerSec ?? i.node.chainBlocksPerSec ?? DEFAULT_CHAIN_BLOCKS_PER_SEC)
        : (i.node.chainBlocksPerSec ?? DEFAULT_CHAIN_BLOCKS_PER_SEC);
    const eta = rate !== null ? etaSec(behindSource, rate / 60 - sourceAdvance) : null;
    const nodeBehind = sourceKind === "node" && T !== null && H !== null && T - H > tol ? T - H : null;
    const sentence =
      `Catching up to ${sourceName} — ${fmtBlocks(behindSource)} behind it` +
      (rate !== null ? `, ${fmtPerMin(rate)} blk/min` : "") +
      (eta !== null && eta > 0 ? `, ETA ${fmtDuration(eta)}` : "") +
      (nodeBehind !== null ? ` · the node itself is ${fmtBlocks(nodeBehind)} behind the tip` : "") +
      ".";
    return { ...out, state: "catching-up", sentence, numbers: genericNumbers() };
  }

  const sourceStale =
    sourceKind === "node" && i.node.headAgeSec !== null && i.node.headAgeSec > NODE_HEAD_STALE_SEC;
  const sourceBehindTip = (T !== null && T - S > tol) || sourceStale;
  if (sourceBehindTip) {
    const tipPart =
      T !== null
        ? `${fmtBlocks(Math.max(0, T - W))} behind the tip`
        : `tip unknown — the node's newest block is ${fmtDuration(i.node.headAgeSec ?? 0)} old`;
    return {
      ...out,
      state: "waiting-on-node",
      sentence:
        sourceKind === "node"
          ? "Waiting on the node — at its executed head; nothing newer exists to ingest until the node executes it."
          : // Owner-ruling default copy (a fallback head behind the tip needs the PR-2 head record).
            "Waiting on the fallback — at its head; nothing newer exists to ingest until it advances.",
      numbers: tipPart + (i.node.state === "frozen" && sourceKind === "node" ? " · the node is not executing" : ""),
    };
  }

  return {
    ...out,
    state: "live",
    sentence:
      (T !== null
        ? `Live — ${fmtBlocks(Math.max(0, T - W))} blocks behind the tip`
        : `Live — ${fmtBlocks(Math.max(0, behindSource))} blocks behind its source`) +
      (rate !== null ? `, ${fmtPerMin(rate)} blk/min committed.` : "."),
    numbers: genericNumbers(),
  };
}

/**
 * Legacy field meanings: `synced` is true only when live; `blocksBehind` is
 * the clamped distance to the head this role's source can serve.
 */
export function pipelineCompat(p: PipelineSyncMetrics): { synced: boolean | null; blocksBehind: number | null } {
  return { synced: p.state === "unknown" ? null : p.state === "live", blocksBehind: p.vsSource };
}

/* -------------------------------------------------------------- gap ledger */

export interface GapLedgerSummaryInput {
  pendingRanges: number;
  pendingBlocks: number;
  parkedRanges: number;
  parkedBlocks: number;
  oldestPendingFrom: number | null;
  newestPendingTo: number | null;
  /** null when the ledger cannot split at the node head (explorer ledger). */
  drainableBlocks: number | null;
  blockedBlocks: number | null;
}

/** The gate holding replay, if any, in the ledger's terms. */
export interface ReplayHold {
  by: "dex" | "explorer";
  lag: number | null;
  yieldAt: number;
  resumeAt: number;
  /** Since when the replayer has been blocked in this gate (unix ms), null when not inside it. */
  since: number | null;
}

export interface GapLedgerInput {
  nowMs: number;
  summary: GapLedgerSummaryInput | null;
  /** When the summary was read (unix ms). */
  summaryAt: number | null;
  /** Ledger slope (positive = shrinking), e.g. drainRatePerMin over metrics history. */
  drainBlocksPerMin: number | null;
  /** The replay meter (Metrics.replayBlocksPerMin). */
  replayBlocksPerMin: number | null;
  lastChunkAt: number | null;
  /** Idle clock origin before any chunk (ReplayStatus.startedAt). */
  replayStartedAt: number | null;
  hold: ReplayHold | null;
}

/** The hold, read from ReplayStatus.gate: the gate the replayer sits in first, else any sticky hold. */
export function replayHold(gate: ReplayGateMetrics | null | undefined): ReplayHold | null {
  if (!gate) return null;
  const dex = (since: number | null): ReplayHold => ({
    by: "dex",
    lag: gate.dexLag,
    yieldAt: gate.dexYield,
    resumeAt: gate.dexResume,
    since,
  });
  const explorer = (since: number | null): ReplayHold => ({
    by: "explorer",
    lag: gate.explorerLag,
    yieldAt: gate.explorerYield,
    resumeAt: gate.explorerResume,
    since,
  });
  if (gate.waitingOn === "explorer" && gate.explorer === "hold") return explorer(gate.waitingSince);
  if (gate.waitingOn === "dex" && gate.dex === "hold") return dex(gate.waitingSince);
  if (gate.explorer === "hold") return explorer(null);
  if (gate.dex === "hold") return dex(null);
  return null;
}

/**
 * Ledger state. Precedence: unknown (no summary) → clear → draining (replay
 * moving, or a chunk in the last 5 min with no hold) → held → blocked-by-node
 * → idle (10 quiet minutes) → draining (5–10 quiet minutes: not yet idle) →
 * unknown (no chunk since boot, inside the idle grace).
 */
export function deriveGapLedgerState(i: GapLedgerInput): GapLedgerMetrics {
  const now = i.nowMs;
  const s = i.summary;
  const base: GapLedgerMetrics = {
    state: "unknown",
    sentence: "Gap ledger not available.",
    numbers: null,
    pendingRanges: s?.pendingRanges ?? null,
    pendingBlocks: s?.pendingBlocks ?? null,
    parkedRanges: s?.parkedRanges ?? null,
    parkedBlocks: s?.parkedBlocks ?? null,
    oldestPendingFrom: s?.oldestPendingFrom ?? null,
    newestPendingTo: s?.newestPendingTo ?? null,
    drainableBlocks: s?.drainableBlocks ?? null,
    blockedBlocks: s?.blockedBlocks ?? null,
    drainBlocksPerMin: null,
    etaSec: null,
    updatedAt: i.summaryAt,
  };
  if (s === null) return base;

  const parkedNote =
    s.parkedRanges > 0
      ? `${fmtBlocks(s.parkedRanges)} ranges · ${fmtBlocks(s.parkedBlocks)} blocks parked`
      : null;
  if (s.pendingBlocks <= 0) {
    return { ...base, state: "clear", sentence: "No history owed.", numbers: parkedNote };
  }

  const replay = i.replayBlocksPerMin;
  const rate =
    i.drainBlocksPerMin !== null && i.drainBlocksPerMin > 0
      ? i.drainBlocksPerMin
      : replay !== null && replay > 0
        ? replay
        : null;
  const reachable = s.drainableBlocks ?? s.pendingBlocks;
  const eta = rate !== null ? etaSec(reachable, rate / 60) : null;
  const numbers = joinParts([
    s.oldestPendingFrom !== null && s.newestPendingTo !== null
      ? `owed ${fmtBlocks(s.oldestPendingFrom)} → ${fmtBlocks(s.newestPendingTo)}`
      : null,
    `${fmtBlocks(s.pendingBlocks)} blocks in ${fmtBlocks(s.pendingRanges)} ranges`,
    s.drainableBlocks !== null ? `${fmtBlocks(s.drainableBlocks)} reachable` : null,
    s.blockedBlocks !== null && s.blockedBlocks > 0 ? `${fmtBlocks(s.blockedBlocks)} above the node` : null,
    parkedNote,
  ]);
  const withRate = { ...base, drainBlocksPerMin: rate, etaSec: eta, numbers };

  const draining = (): GapLedgerMetrics => {
    let sentence =
      `${fmtBlocks(s.pendingBlocks)} blocks owed in ${fmtBlocks(s.pendingRanges)} ranges. ` +
      `Draining${rate !== null ? ` ${fmtPerMin(rate)} blk/min` : ""}`;
    if (s.drainableBlocks !== null) {
      sentence += ` — ${fmtBlocks(s.drainableBlocks)} reachable now${eta !== null && eta > 0 ? ` (≈ ${fmtDuration(eta)})` : ""}`;
    }
    if (s.blockedBlocks !== null && s.blockedBlocks > 0) {
      sentence += `, ${fmtBlocks(s.blockedBlocks)} wait for the node`;
    }
    sentence += ".";
    if (parkedNote !== null) sentence += ` ${parkedNote}.`;
    return { ...withRate, state: "draining", sentence };
  };

  const recentChunk = i.lastChunkAt !== null && now - i.lastChunkAt <= GAP_DRAINING_WINDOW_MS;
  if ((replay !== null && replay > 0) || (recentChunk && i.hold === null)) return draining();

  if (i.hold !== null) {
    const h = i.hold;
    const who = h.by === "dex" ? "DEX live tail" : "explorer";
    let lagPart = "";
    if (h.lag !== null) {
      // Sticky hysteresis: a held gate can read below its yield line, so name
      // the line that will release it rather than claim lag > yield.
      lagPart =
        h.lag > h.yieldAt
          ? ` (lag ${fmtBlocks(h.lag)} > ${fmtBlocks(h.yieldAt)})`
          : ` (lag ${fmtBlocks(h.lag)}, resumes at ≤ ${fmtBlocks(h.resumeAt)})`;
    }
    return {
      ...withRate,
      state: "held",
      sentence:
        `Replay paused — yielding to the ${who}${lagPart}` +
        `${h.since !== null ? ` since ${fmtClock(h.since, now)}` : ""}.`,
    };
  }

  if (s.drainableBlocks === 0) {
    return {
      ...withRate,
      state: "blocked-by-node",
      sentence:
        "All owed blocks lie above what the node has executed; the drain resumes as the node executes them.",
    };
  }

  const quietSince = i.lastChunkAt ?? i.replayStartedAt;
  if (quietSince !== null && now - quietSince >= GAP_IDLE_MS) {
    return {
      ...withRate,
      state: "idle",
      sentence:
        `Replay is not running — no chunk in ${fmtDuration((now - quietSince) / 1000)} and nothing ` +
        "is holding it. Check the indexer process.",
    };
  }
  if (i.lastChunkAt !== null) return draining();
  // Owner-ruling default copy: the boot window before the first chunk lands.
  return { ...withRate, state: "unknown", sentence: "Replay has not committed a chunk since this process started." };
}

/** The explorer gap healer's record as the ledger reads it. */
export interface ExplorerHealerInput {
  active: boolean;
  lastLag: number | null;
  range: { from: number; to: number } | null;
  /** Inside the stale line when read, judged on `silentMs`'s origin. */
  fresh: boolean;
  /**
   * How long the healer has gone without a write while blocks were owed:
   * from its write time, or from `owedSince` when the record predates the
   * owed ranges (it names no range, and is re-stamped only while it holds one).
   */
  silentMs: number;
  /**
   * When healedBlocksTotal was last seen to advance in the current run of
   * owed blocks; null when not seen since this process began reading, or only
   * before the ledger last read clear.
   */
  lastHealAt: number | null;
  /** When this process first read a healer record. */
  seenSince: number;
  /**
   * When this process first read the current run of owed blocks; null while
   * it has not. With `seenSince`, the later of the two is the idle clock's
   * origin, since a heal from an earlier run says nothing about this one.
   */
  owedSince: number | null;
  /** The healer's own gate lines (pause above, resume at or under). */
  pauseAt: number;
  resumeAt: number;
  /** Blocks set aside because the node cannot serve them (absent: an older record). */
  unservableBlocks?: number;
  /** Blocks the fallback RPC has filled, ever (absent: an older record). */
  fallbackHealedBlocks?: number;
}

export interface ExplorerLedgerInput {
  nowMs: number;
  summary: GapLedgerSummaryInput | null;
  summaryAt: number | null;
  /** Ledger slope (positive = shrinking). */
  drainBlocksPerMin: number | null;
  /** Null / absent: no healer record (an explorer build from before it). */
  healer?: ExplorerHealerInput | null;
}

/**
 * The explorer's owed ranges. With a fresh healer record the state follows
 * the healer — draining (a chunk healed in the last 5 min), held (its lag
 * gate yields to the explorer live tail), idle (gate open, no chunk for 10
 * min) — on the DEX ledger's precedence. Without one (older explorer build,
 * a record past its stale line, or one written before the owed ranges
 * appeared) the only evidence is the ledger's own slope: clear, draining, or
 * unknown — never idle or held on a guess.
 */
export function deriveExplorerLedgerState(i: ExplorerLedgerInput): GapLedgerMetrics {
  const g = deriveExplorerLedgerCore(i);
  const h = i.healer ?? null;
  if (h === null) return g;
  // Shown while non-zero, whatever the ledger state or the record's age: a
  // block the node cannot serve, and every block the fallback RPC filled, are
  // facts about the node an operator should see (owner, 2026-10-06: monitor
  // whether the fallback is ever used). Default copy.
  const unservable = h.unservableBlocks ?? 0;
  const viaFallback = h.fallbackHealedBlocks ?? 0;
  const ledger = joinParts([
    unservable > 0 ? `${fmtBlocks(unservable)} blocked (node cannot serve)` : null,
    viaFallback > 0 ? `${fmtBlocks(viaFallback)} filled from the fallback RPC` : null,
  ]);
  return ledger === null ? g : { ...g, numbers: joinParts([g.numbers, ledger]) };
}

function deriveExplorerLedgerCore(i: ExplorerLedgerInput): GapLedgerMetrics {
  const now = i.nowMs;
  const h = i.healer ?? null;
  // The healer names its next range in every write while one is owed; a
  // record without one was written before these ranges, and its gate and
  // counter describe the previous run.
  const predates = h !== null && h.range === null && i.summary !== null && i.summary.pendingBlocks > 0;
  if (h !== null && h.fresh && !predates && i.summary !== null) {
    const runStart = Math.max(h.seenSince, h.owedSince ?? h.seenSince);
    const g = deriveGapLedgerState({
      nowMs: now,
      summary: i.summary,
      summaryAt: i.summaryAt,
      drainBlocksPerMin: i.drainBlocksPerMin,
      replayBlocksPerMin: null,
      lastChunkAt: h.lastHealAt,
      replayStartedAt: runStart,
      hold: h.active
        ? null
        : { by: "explorer", lag: h.lastLag, yieldAt: h.pauseAt, resumeAt: h.resumeAt, since: null },
    });
    const numbers =
      g.state === "clear" ? g.numbers : joinParts([g.numbers, h.range !== null ? `healer at ${fmtBlocks(h.range.from)}` : null]);
    let sentence = g.sentence;
    // Owner-ruling default copy (held / idle / unknown).
    if (g.state === "held") {
      const lag =
        h.lastLag === null
          ? ""
          : h.lastLag > h.pauseAt
            ? ` (lag ${fmtBlocks(h.lastLag)} > ${fmtBlocks(h.pauseAt)})`
            : ` (lag ${fmtBlocks(h.lastLag)}, resumes at ≤ ${fmtBlocks(h.resumeAt)})`;
      sentence = `Healing paused — yielding to the explorer live tail${lag}.`;
    } else if (g.state === "idle") {
      const quiet = (now - (h.lastHealAt ?? runStart)) / 1000;
      sentence =
        `Healer is not healing — no chunk in ${fmtDuration(quiet)} and its lag gate is open. ` +
        "Check the explorer process.";
    } else if (g.state === "unknown") {
      sentence =
        h.owedSince !== null && h.owedSince > h.seenSince
          ? "The explorer gap healer has not healed a chunk since these ranges became owed."
          : "The explorer gap healer has not healed a chunk since this process began reading its record.";
    }
    return { ...g, sentence, numbers };
  }

  const draining = i.drainBlocksPerMin !== null && i.drainBlocksPerMin > 0;
  const g = deriveGapLedgerState({
    nowMs: now,
    summary: i.summary,
    summaryAt: i.summaryAt,
    drainBlocksPerMin: i.drainBlocksPerMin,
    replayBlocksPerMin: draining ? i.drainBlocksPerMin : null,
    lastChunkAt: null,
    replayStartedAt: null,
    hold: null,
  });
  if (g.state !== "unknown" || i.summary === null) return g;
  // Owner-ruling default copy.
  const why =
    h === null
      ? "no state record from the explorer gap healer (older explorer build)"
      : h.fresh
        ? "the explorer gap healer has not picked these ranges up yet"
        : `the explorer gap healer has not reported for ${fmtDuration(h.silentMs / 1000)}`;
  return {
    ...g,
    sentence:
      `${fmtBlocks(i.summary.pendingBlocks)} blocks owed in ${fmtBlocks(i.summary.pendingRanges)} ` +
      `ranges — not measurably draining; ${why}.`,
  };
}

/** Pipeline state words for pills and status text (the design's copy). */
export const PIPELINE_WORDS: Record<PipelineState, string> = {
  live: "live",
  "waiting-on-node": "waiting on node",
  "catching-up": "catching up",
  "parked-above-node": "parked above node",
  stalled: "stalled",
  off: "off",
  unknown: "unknown",
};

/** Node state words; the archive card says "re-executing" for catching-up. */
export const NODE_WORDS: Record<NodeSyncState, string> = {
  following: "following",
  "catching-up": "re-executing",
  frozen: "frozen",
  unreachable: "unreachable",
  unknown: "unknown",
};

/* ----------------------------------------------------------------- sources */

export interface SourceRoleInput {
  nowMs: number;
  role: string;
  mode: "primary" | "fallback" | null;
  since: number | null;
  updatedAt: number | null;
  stale: boolean;
  /** Must already be scrubbed. */
  lastFailoverReason: string | null;
  primaryKind: "self-hosted-node" | "hosted" | null;
  primaryHead?: number | null;
  fallbackHead?: number | null;
  headLagBlocks?: number | null;
  probedAt?: number | null;
  priorFallback?: { since: number; reason: string | null; resetAt: number } | null;
  nodeState: NodeSyncState;
  nodeBehindTip: number | null;
  /**
   * The fallback provider's display name. Defaults to the public Robinhood
   * RPC, the only fallback since the 2026-10-01 owner ruling retired Dwellir.
   */
  fallbackLabel?: string;
}

const PRIMARY_LABEL: Record<"self-hosted-node" | "hosted", string> = {
  "self-hosted-node": "node",
  hosted: "hosted RPC",
};

/**
 * Source state. Precedence: stale (its record cannot be trusted) →
 * reset-by-restart (primary now, but a restart wiped a fallback trip while
 * the node is still not following) → fallback → primary. Visibility only.
 */
export function deriveSourceState(i: SourceRoleInput): SourceRoleMetrics {
  const now = i.nowMs;
  const fallbackLabel = i.fallbackLabel ?? "public RPC";
  const primaryLabel = i.primaryKind !== null ? PRIMARY_LABEL[i.primaryKind] : "primary endpoint";
  const prior = i.priorFallback ?? null;
  let state: SourceState;
  let text: string;
  if (i.stale) {
    state = "stale";
    text =
      `${i.role} — not reporting` +
      (i.updatedAt !== null ? ` (last ${ago(i.updatedAt, now)})` : " (never reported)");
  } else if (i.mode !== "fallback" && prior !== null && i.nodeState !== "following") {
    state = "reset-by-restart";
    const still =
      i.nodeBehindTip !== null && i.nodeBehindTip > 0
        ? `${fmtBlocks(i.nodeBehindTip)} behind`
        : i.nodeState;
    text =
      `${i.role} — ${primaryLabel} (primary). Breaker RESET BY RESTART ${fmtClock(prior.resetAt, now)}; ` +
      `it was on the fallback since ${fmtClock(prior.since, now)}` +
      `${prior.reason !== null ? ` (${prior.reason})` : ""} and the node is still ${still}.`;
  } else if (i.mode === "fallback") {
    state = "fallback";
    text =
      `${i.role} — ${fallbackLabel} (fallback` +
      `${i.since !== null ? ` since ${fmtClock(i.since, now)}` : ""}` +
      `${i.lastFailoverReason !== null ? `: ${i.lastFailoverReason}` : ""})` +
      (i.headLagBlocks !== undefined && i.headLagBlocks !== null
        ? ` · primary lagging ${fmtBlocks(i.headLagBlocks)}`
        : "");
  } else {
    state = "primary";
    text = `${i.role} — ${primaryLabel} (primary)`;
  }
  return {
    role: i.role,
    state,
    text,
    mode: i.mode,
    since: i.since,
    primaryKind: i.primaryKind,
    primaryHead: i.primaryHead ?? null,
    fallbackHead: i.fallbackHead ?? null,
    headLagBlocks: i.headLagBlocks ?? null,
    probedAt: i.probedAt ?? null,
    priorFallback: prior,
    stale: i.stale,
  };
}

/* ---------------------------------------------------------------- timeline */

/**
 * Linear block-axis domain for the timeline: every mark plus the oldest owed
 * block, padded 1% each side, never narrower than `minSpan` — a caught-up
 * fleet is one full-width bar centred on the tip, not five stacked ticks.
 */
export function timelineDomain(input: {
  tip: number | null;
  marks: ReadonlyArray<number | null>;
  oldestPendingFrom?: number | null;
  minSpan?: number;
}): { lo: number; hi: number } | null {
  const values: number[] = [];
  for (const v of [input.tip, input.oldestPendingFrom ?? null, ...input.marks]) {
    if (v !== null && Number.isFinite(v)) values.push(v);
  }
  if (values.length === 0) return null;
  const minSpan = input.minSpan ?? TIMELINE_MIN_SPAN_BLOCKS;
  const rawLo = Math.min(...values);
  const rawHi = Math.max(...values);
  const pad = (rawHi - rawLo) * 0.01;
  let lo = rawLo - pad;
  let hi = rawHi + pad;
  if (hi - lo < minSpan) {
    const anchor = input.tip ?? rawHi;
    const half = Math.max(minSpan / 2, anchor - rawLo, rawHi - anchor);
    lo = anchor - half;
    hi = anchor + half;
  }
  return { lo: Math.max(0, Math.floor(lo)), hi: Math.ceil(hi) };
}

/* ------------------------------------------------------------ tones, summary */

export function nodeTone(s: NodeSyncState): ChainTone {
  if (s === "following") return "good";
  if (s === "catching-up") return "warn";
  if (s === "frozen" || s === "unreachable") return "bad";
  return "dim";
}

export function pipelineTone(s: PipelineState): ChainTone {
  if (s === "live") return "good";
  if (s === "waiting-on-node") return "info";
  if (s === "catching-up" || s === "parked-above-node") return "warn";
  if (s === "stalled") return "bad";
  return "dim";
}

export function ledgerTone(s: GapLedgerState): ChainTone {
  if (s === "clear") return "good";
  if (s === "draining") return "info";
  if (s === "held") return "warn";
  if (s === "idle") return "bad";
  return "dim";
}

export function sourceTone(s: SourceState): ChainTone {
  if (s === "primary") return "good";
  if (s === "fallback" || s === "reset-by-restart") return "warn";
  return "dim";
}

const TONE_RANK: Record<ChainTone, number> = { good: 0, dim: 1, info: 1, warn: 2, bad: 3 };

/**
 * The headline is the sentence of the worst-toned item, scanning node →
 * pipelines → gaps → sources and keeping the first at that tone.
 */
export function summarizeChain(parts: {
  node: NodeSyncMetrics;
  pipelines: ReadonlyArray<PipelineSyncMetrics | null>;
  gaps: ReadonlyArray<GapLedgerMetrics | null>;
  sources: ReadonlyArray<SourceRoleMetrics>;
}): { headline: string; worst: "good" | "info" | "warn" | "bad" } {
  const items: Array<{ tone: ChainTone; text: string }> = [
    { tone: nodeTone(parts.node.state), text: parts.node.sentence },
  ];
  for (const p of parts.pipelines) if (p) items.push({ tone: pipelineTone(p.state), text: p.sentence });
  for (const g of parts.gaps) if (g) items.push({ tone: ledgerTone(g.state), text: g.sentence });
  for (const s of parts.sources) items.push({ tone: sourceTone(s.state), text: s.text });
  let best = items[0];
  for (const it of items) if (TONE_RANK[it.tone] > TONE_RANK[best.tone]) best = it;
  const worst = best.tone === "dim" ? "info" : best.tone;
  return { headline: best.text, worst };
}
