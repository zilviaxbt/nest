"use client";

/**
 * Follow state for wallets — the ONE place the app answers "am I following
 * this trader?" (owner ruling 2026-08-24 #1: the server-side WALLET_TRADE
 * alert rule IS the follow state; nothing else stores it. This module is the
 * hedge from that ruling — if follows ever move to a real favourites service,
 * this file is the only thing that changes.)
 *
 * WHAT COUNTS AS FOLLOWING (the reviewed predicate — all three parts matter):
 *   condition === "WALLET_TRADE" && oneShot === false && enabled === true
 * A muted repeating rule is a distinct third state ("muted"), whose action is
 * PATCH {enabled:true} — never a second POST, which would duplicate: the
 * server has NO unique constraint on (owner, condition, target). One-shot
 * wallet-trade rules are ignored entirely — a user can build one by hand, it
 * fires once and retires, and it is not a follow; Unfollow must never reach
 * one (DELETE cascades the rule's fire history).
 *
 * WALLET-SWITCH SAFETY (the unread.ts pattern): a bare Map in React state is
 * unsafe because the wallet context sets the new address asynchronously —
 * there is a committed render where wallet B is active while wallet A's rules
 * are still mapped, and a click there DELETEs A's rule under B's session.
 * So this is a module singleton keyed by address: every async reply is
 * dropped unless the store still belongs to the address it was issued for.
 *
 * RECONCILE BEFORE CREATE: sessions expire daily, so "connected wallet, no
 * stored session" is the ordinary state, and the rules map is then UNKNOWN.
 * follow() therefore always goes authorize → read → reconcile → create; a
 * create-first path would mint a duplicate for every returning user.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";

import {
  AlertsRequestError,
  createAlertRule,
  deleteAlertRule,
  fetchAlertRules,
  patchAlertRule,
} from "@/lib/alerts/client";
import type { AlertRuleDto } from "@/lib/alerts-shared/types";
import { readChatSession } from "@/lib/chat/session-client";
import { shortenAddress } from "@/lib/explorer/format";
import { ensureWalletSession } from "@/lib/social/client";

export type FollowState = "followed" | "muted" | "none" | "unknown";

interface FollowsSnapshot {
  /** Wallet the map belongs to; null = logged out. */
  address: string | null;
  /** null = not fetched for this wallet yet (no session, or fetch pending). */
  byTarget: ReadonlyMap<string, AlertRuleDto> | null;
  /** Rule-cap tally from the same read — every rule counts, muted included. */
  count: number;
  cap: number;
  loading: boolean;
}

let snapshot: FollowsSnapshot = {
  address: null,
  byTarget: null,
  count: 0,
  cap: 30,
  loading: false,
};

/**
 * ALL store operations are serialized through this chain. The review traced
 * two real races through unserialized ops: (a) two Follow clicks on different
 * rows — each emit was built from its OWN reconcile fetch, so the second
 * click's emit erased the first click's rule from the map (server fine, UI
 * showing "Follow" on a wallet whose rule fires); (b) a mount-time sync
 * resolving late erased a rule created mid-flight. With one op in flight at a
 * time, every mutation sees its predecessor's map. A queued op runs whether
 * its predecessor resolved or rejected.
 */
let opChain: Promise<unknown> = Promise.resolve();
function serialized<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  opChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const listeners = new Set<() => void>();

function emit(next: Partial<FollowsSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot(): FollowsSnapshot {
  return snapshot;
}

/** The repeating WALLET_TRADE rule per lowercased target (enabled OR muted). */
function indexRules(rules: AlertRuleDto[]): Map<string, AlertRuleDto> {
  const map = new Map<string, AlertRuleDto>();
  for (const rule of rules) {
    if (rule.condition !== "WALLET_TRADE" || rule.oneShot) continue;
    const key = rule.target.toLowerCase();
    const held = map.get(key);
    // Prefer an enabled rule over a muted one when both exist for a target.
    if (!held || (!held.enabled && rule.enabled)) map.set(key, rule);
  }
  return map;
}

/** True while the reply still belongs to the wallet it was issued for. */
function still(address: string): boolean {
  return snapshot.address?.toLowerCase() === address.toLowerCase();
}

/**
 * Load the wallet's rules using a STORED session only — mounts must never pop
 * a signature. No session leaves the map null (state reads "unknown").
 *
 * Serialized, and the claim is re-checked INSIDE the op: a stale caller (an
 * authorize closure from before a wallet switch) must not steal the store
 * from the wallet that owns it now — the review traced that steal through to
 * a DELETE of the old wallet's rule under the new wallet's session. The hook
 * passes `claim: true` for the wallet it currently renders; stale callers get
 * the default, which only refreshes a store they still own.
 */
export async function syncFollows(address: string, opts?: { claim?: boolean }): Promise<void> {
  return serialized(async () => {
    if (opts?.claim || snapshot.address === null) {
      // Claiming an UNCLAIMED store steals nothing; the explicit flag is the
      // hook asserting "this is the wallet actually connected".
      emit({ address, byTarget: null, loading: false });
    } else if (!still(address)) {
      return; // store belongs to a different wallet now — do not steal it
    }
    const session = readChatSession(address);
    if (!session) return;
    emit({ loading: true });
    try {
      const res = await fetchAlertRules(session.token);
      if (!still(address)) return;
      emit({ byTarget: indexRules(res.rules), count: res.count, cap: res.cap, loading: false });
    } catch {
      if (!still(address)) return;
      // Unknown beats wrong: a failed read keeps the map null, so buttons show
      // "Follow" and the click path reconciles before creating.
      emit({ byTarget: null, loading: false });
    }
  });
}

export function clearFollows(): void {
  emit({ address: null, byTarget: null, count: 0, loading: false });
}

/** The refusal surfaced inline on the clicked row (409 carries the cap). */
export interface FollowRefusal {
  message: string;
  atCap: boolean;
}

function refusalOf(err: unknown): FollowRefusal {
  if (err instanceof AlertsRequestError) {
    // The cap copy renders VERBATIM (house rule) with the tally beside it.
    return { message: err.message, atCap: err.status === 409 };
  }
  return { message: err instanceof Error ? err.message : "Follow failed", atCap: false };
}

/**
 * Follow a trader: authorize → read → reconcile → create (or un-mute).
 * Resolves to the resulting state; throws {@link FollowRefusal} via reject.
 */
export async function followWallet(
  address: string,
  signMessage: (msg: string) => Promise<string | null | undefined>,
  target: string,
): Promise<FollowState> {
  // The signature prompt stays OUTSIDE the serialized section — a user
  // reading a wallet popup must not block every other store operation.
  const token = await ensureWalletSession(address, signMessage as never);
  return serialized(() => followInner(address, token, target));
}

async function followInner(
  address: string,
  token: string,
  target: string,
): Promise<FollowState> {
  const wallet = target.toLowerCase();
  // Claim only an UNCLAIMED or same-wallet store. An occupied store belonging
  // to another wallet means this call is stale (the user switched mid-prompt)
  // — refuse rather than steal; the hook's self-heal keeps the store with the
  // wallet actually connected.
  if (snapshot.address === null) emit({ address, byTarget: null, loading: false });
  else if (!still(address)) throw refusalOf(new Error("Wallet changed"));

  // Reconcile against the SERVER, not the cache — the cache may be null
  // (expired session until a second ago) or stale (another tab followed).
  let rules;
  try {
    rules = await fetchAlertRules(token);
  } catch (err) {
    throw refusalOf(err);
  }
  if (!still(address)) throw refusalOf(new Error("Wallet changed"));
  const map = indexRules(rules.rules);
  emit({ byTarget: map, count: rules.count, cap: rules.cap });

  const held = map.get(wallet);
  if (held?.enabled) return "followed"; // already following — no duplicate POST
  try {
    if (held) {
      // Muted: re-enable the existing rule. Never a second POST.
      const res = await patchAlertRule(token, held.id, { owner: address, enabled: true });
      if (still(address)) {
        // Merge into the LIVE snapshot, not this call's captured map — under
        // serialization they are the same thing, but a captured-map emit is
        // the exact clobber shape the review confirmed, so it stays banned.
        const next = new Map(snapshot.byTarget ?? map);
        next.set(wallet, res.rule);
        emit({ byTarget: next });
      }
      return "followed";
    }
    const res = await createAlertRule(token, {
      owner: address,
      condition: "WALLET_TRADE",
      target: wallet,
      params: {},
      // Same label the alert form generates, so the rule reads identically in
      // the Alerts Center whichever path created it.
      label: `Trades by ${shortenAddress(wallet, 6)}`,
      oneShot: false,
      enabled: true,
    });
    if (still(address)) {
      const next = new Map(snapshot.byTarget ?? map);
      next.set(wallet, res.rule);
      emit({ byTarget: next, count: snapshot.count + 1 });
    }
    return "followed";
  } catch (err) {
    throw refusalOf(err);
  }
}

/**
 * Mute = PATCH {enabled:false} on the indexed repeating rule. The rule keeps
 * its slot under the 30-cap and fires nothing; missed trades are NOT replayed
 * on unmute (the evaluator is forward-only) — every surface presenting mute
 * must say so. Unmute is followWallet, which PATCHes the same rule back on.
 */
export async function muteWallet(address: string, target: string): Promise<FollowState> {
  return serialized(async () => {
    const wallet = target.toLowerCase();
    if (!still(address)) throw refusalOf(new Error("Wallet changed"));
    const session = readChatSession(address);
    if (!session) throw refusalOf(new Error("Session expired — connect again"));
    const held = snapshot.byTarget?.get(wallet);
    if (!held) return "none";
    if (!held.enabled) return "muted"; // already muted — nothing to send
    try {
      const res = await patchAlertRule(session.token, held.id, {
        owner: address,
        enabled: false,
      });
      if (still(address) && snapshot.byTarget) {
        const next = new Map(snapshot.byTarget);
        next.set(wallet, res.rule);
        emit({ byTarget: next });
      }
      return "muted";
    } catch (err) {
      throw refusalOf(err);
    }
  });
}

/**
 * Unfollow = DELETE (owner ruling #2), scoped to the repeating rule this
 * module indexes — a hand-built one-shot can never be reached from here.
 */
export async function unfollowWallet(address: string, target: string): Promise<FollowState> {
  return serialized(() => unfollowInner(address, target));
}

async function unfollowInner(address: string, target: string): Promise<FollowState> {
  const wallet = target.toLowerCase();
  // Entry guard: a destructive op may only act on a store this wallet owns.
  // Without it, a stolen store composes into deleting the OTHER wallet's rule
  // id under this wallet's session (the 404 then reads as success).
  if (!still(address)) throw refusalOf(new Error("Wallet changed"));
  const session = readChatSession(address);
  if (!session) throw refusalOf(new Error("Session expired — connect again"));
  const held = snapshot.byTarget?.get(wallet);
  if (!held) return "none";
  try {
    await deleteAlertRule(session.token, held.id);
  } catch (err) {
    if (err instanceof AlertsRequestError && err.status === 404) {
      // Already gone (deleted in another tab) — fall through to state update.
    } else {
      throw refusalOf(err);
    }
  }
  if (still(address) && snapshot.byTarget) {
    const next = new Map(snapshot.byTarget);
    next.delete(wallet);
    emit({ byTarget: next, count: Math.max(0, snapshot.count - 1) });
  }
  return "none";
}

/* ── React surface ───────────────────────────────────────────────────── */

export interface FollowedWallets {
  /** Follow state for a target address (any case). */
  stateFor(target: string): FollowState;
  /** Lowercased addresses currently followed OR muted, for list surfaces. */
  followedTargets: string[];
  /** The rule behind a target, for label/id needs. */
  ruleFor(target: string): AlertRuleDto | undefined;
  count: number;
  cap: number;
  loading: boolean;
  /**
   * True only once this wallet's rules have actually been READ. While false,
   * an empty followedTargets means "unknown", and no surface may render it as
   * "you follow nobody" — unknown and none are different truths.
   */
  ready: boolean;
}

export function useFollowedWallets(address: string | null | undefined): FollowedWallets {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Self-healing claim: `snap.address` is in the deps, so if ANY stale caller
  // claims the store for another wallet (the one-way-ratchet steal the review
  // traced), the resulting re-render re-runs this effect, which sees the
  // mismatch and re-claims for the wallet actually connected. The stale
  // caller's in-flight replies then die on still().
  useEffect(() => {
    if (!address) {
      if (snapshot.address !== null) clearFollows();
      return;
    }
    if (snap.address?.toLowerCase() !== address.toLowerCase()) {
      void syncFollows(address, { claim: true });
    }
  }, [address, snap.address]);

  const stateFor = useCallback(
    (target: string): FollowState => {
      if (!snap.address || snap.byTarget === null) return "unknown";
      const held = snap.byTarget.get(target.toLowerCase());
      if (!held) return "none";
      return held.enabled ? "followed" : "muted";
    },
    [snap],
  );

  const ruleFor = useCallback(
    (target: string) => snap.byTarget?.get(target.toLowerCase()),
    [snap],
  );

  return {
    stateFor,
    ruleFor,
    followedTargets: snap.byTarget ? [...snap.byTarget.keys()] : [],
    count: snap.count,
    cap: snap.cap,
    loading: snap.loading,
    ready: snap.byTarget !== null,
  };
}

/** Test seam — reset the singleton between cases. */
export function resetFollowsForTests(): void {
  snapshot = { address: null, byTarget: null, count: 0, cap: 30, loading: false };
  listeners.clear();
  opChain = Promise.resolve();
}

/** Test seam — observe the store without a React render. */
export function getFollowsSnapshotForTests(): FollowsSnapshot {
  return snapshot;
}
