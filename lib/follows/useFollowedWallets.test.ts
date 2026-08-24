/**
 * The follow-state singleton. Every case here is one of the failure modes the
 * plan review confirmed against the real files — each rejected the first
 * design, so each gets pinned:
 *   - the predicate (one-shot and muted rules are NOT "following"),
 *   - reconcile-before-create (returning users must not mint duplicates —
 *     the server has NO unique constraint on (owner, condition, target)),
 *   - muted → PATCH, never a second POST,
 *   - wallet-switch safety (wallet A's reply must never land under wallet B),
 *   - unfollow tolerates a rule already deleted in another tab.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  followWallet,
  getFollowsSnapshotForTests,
  resetFollowsForTests,
  syncFollows,
  unfollowWallet,
} from "./useFollowedWallets";
import type { AlertRuleDto } from "@/lib/alerts-shared/types";

const A = "0xAAAA000000000000000000000000000000000001";
const B = "0xBBBB000000000000000000000000000000000002";
const TRADER = "0x549c902c63787a66424f8422e8968481694892f3";

const fetchAlertRules = vi.fn();
const createAlertRule = vi.fn();
const patchAlertRule = vi.fn();
const deleteAlertRule = vi.fn();

vi.mock("@/lib/alerts/client", () => ({
  AlertsRequestError: class AlertsRequestError extends Error {
    status: number;
    limit?: number;
    constructor(message: string, status: number, limit?: number) {
      super(message);
      this.status = status;
      this.limit = limit;
    }
  },
  fetchAlertRules: (...a: unknown[]) => fetchAlertRules(...a),
  createAlertRule: (...a: unknown[]) => createAlertRule(...a),
  patchAlertRule: (...a: unknown[]) => patchAlertRule(...a),
  deleteAlertRule: (...a: unknown[]) => deleteAlertRule(...a),
}));

vi.mock("@/lib/social/client", () => ({
  ensureWalletSession: async () => "session-token",
}));

vi.mock("@/lib/chat/session-client", () => ({
  readChatSession: () => ({ token: "session-token", expiresAt: Date.now() + 60_000 }),
}));

function rule(over: Partial<AlertRuleDto>): AlertRuleDto {
  return {
    id: 1,
    owner: A,
    targetType: "WALLET",
    target: TRADER,
    condition: "WALLET_TRADE",
    params: {},
    label: null,
    channels: ["INBOX"],
    enabled: true,
    oneShot: false,
    cooldownSec: 0,
    createdAt: 0,
    updatedAt: 0,
    createdBlock: 0,
    lastFiredAt: null,
    fireCount: 0,
    ...over,
  } as AlertRuleDto;
}

beforeEach(() => {
  resetFollowsForTests();
  vi.clearAllMocks();
});

describe("the follow predicate", () => {
  it("does not count one-shot or foreign rules as follows", async () => {
    fetchAlertRules.mockResolvedValue({
      rules: [
        rule({ id: 1, oneShot: true }), // hand-built one-shot: NOT a follow
        rule({ id: 2, condition: "WALLET_ANY_TX" }), // different condition
      ],
      count: 2,
      cap: 30,
    });
    await syncFollows(A);
    // followWallet must therefore CREATE, not skip.
    createAlertRule.mockResolvedValue({ rule: rule({ id: 3 }) });
    await followWallet(A, async () => "sig", TRADER);
    expect(createAlertRule).toHaveBeenCalledTimes(1);
    // ...and Unfollow can never reach the one-shot: nothing indexed it.
  });
});

describe("reconcile before create", () => {
  it("skips the POST when an enabled repeating rule already exists server-side", async () => {
    // The daily case: session expired, map unknown, user clicks Follow on a
    // wallet they already follow. Create-first would duplicate forever.
    fetchAlertRules.mockResolvedValue({ rules: [rule({ id: 7 })], count: 1, cap: 30 });
    const state = await followWallet(A, async () => "sig", TRADER);
    expect(state).toBe("followed");
    expect(createAlertRule).not.toHaveBeenCalled();
    expect(patchAlertRule).not.toHaveBeenCalled();
  });

  it("re-enables a muted rule with PATCH — never a second POST", async () => {
    fetchAlertRules.mockResolvedValue({
      rules: [rule({ id: 9, enabled: false })],
      count: 1,
      cap: 30,
    });
    patchAlertRule.mockResolvedValue({ rule: rule({ id: 9, enabled: true }) });
    const state = await followWallet(A, async () => "sig", TRADER);
    expect(state).toBe("followed");
    expect(patchAlertRule).toHaveBeenCalledWith("session-token", 9, {
      owner: A,
      enabled: true,
    });
    expect(createAlertRule).not.toHaveBeenCalled();
  });

  it("creates a REPEATING rule when none exists", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [], count: 0, cap: 30 });
    createAlertRule.mockResolvedValue({ rule: rule({ id: 11 }) });
    await followWallet(A, async () => "sig", TRADER);
    expect(createAlertRule).toHaveBeenCalledTimes(1);
    const input = createAlertRule.mock.calls[0][1] as { oneShot: boolean; target: string };
    expect(input.oneShot).toBe(false); // one-shot would retire after ONE trade
    expect(input.target).toBe(TRADER.toLowerCase());
  });
});

describe("wallet-switch safety", () => {
  it("keeps operations serialized: B's claim waits for A's in-flight sync", async () => {
    let resolveA!: (v: unknown) => void;
    fetchAlertRules.mockImplementationOnce(() => new Promise((r) => (resolveA = r)));
    const syncA = syncFollows(A, { claim: true }); // in flight for A…
    // The serialized op body starts on a microtask — flush so A's fetch is
    // actually issued (and resolveA assigned) before we resolve it.
    await new Promise((r) => setTimeout(r, 0));
    fetchAlertRules.mockResolvedValueOnce({ rules: [], count: 0, cap: 30 });
    const syncB = syncFollows(B, { claim: true }); // …queued behind A
    resolveA({ rules: [rule({ id: 1 })], count: 1, cap: 30 });
    await syncA;
    await syncB;
    // B owns the store, empty — A's rules were applied and then superseded by
    // B's claim, never blended into B's view.
    const snap = getFollowsSnapshotForTests();
    expect(snap.address).toBe(B);
    expect(snap.byTarget?.size).toBe(0);
    // A reconcile-backed follow under B must therefore CREATE (rule 1 was A's).
    fetchAlertRules.mockResolvedValue({ rules: [], count: 0, cap: 30 });
    createAlertRule.mockResolvedValue({ rule: rule({ id: 2, owner: B }) });
    await followWallet(B, async () => "sig", TRADER);
    expect(createAlertRule).toHaveBeenCalledTimes(1);
  });

  it("REFUSES a stale wallet's follow instead of stealing the store (one-way-ratchet fix)", async () => {
    // The review's trace: authorize closured wallet A across a signature
    // prompt, the user switched to B, then A's continuation ran. It must be
    // refused — the previous design let it claim the store, after which B's
    // UI rendered A's follows and Unfollow deleted by A's rule id under B's
    // session (404 read as success).
    fetchAlertRules.mockResolvedValue({ rules: [], count: 0, cap: 30 });
    await syncFollows(B, { claim: true }); // B is the connected wallet
    await expect(followWallet(A, async () => "sig", TRADER)).rejects.toMatchObject({
      message: "Wallet changed",
    });
    await expect(unfollowWallet(A, TRADER)).rejects.toMatchObject({
      message: "Wallet changed",
    });
    expect(getFollowsSnapshotForTests().address).toBe(B); // store never stolen
  });

  it("a stale unclaimed-flag sync cannot steal an owned store", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [rule({ id: 3, owner: B })], count: 1, cap: 30 });
    await syncFollows(B, { claim: true });
    await syncFollows(A); // shelf-authorize style call, stale closure — no claim
    const snap = getFollowsSnapshotForTests();
    expect(snap.address).toBe(B);
    expect(snap.byTarget?.size).toBe(1);
  });
});

describe("concurrent follows", () => {
  it("two overlapping follows on different traders BOTH survive in the store", async () => {
    // The review's clobber: each call's emit was built from its own captured
    // reconcile map, so the second click's emit erased the first click's rule
    // — row flips back to "Follow" while the rule fires, and the shelf's
    // Unfollow silently no-ops. Serialization makes the second call see the
    // first call's write.
    const OTHER = "0x1111111111111111111111111111111111111111";
    // A STATEFUL mock server: created rules must show up in later reads —
    // that is what the real reconcile leans on, and modelling the server as
    // forgetful would fail the test for the wrong reason.
    const serverRules: AlertRuleDto[] = [];
    fetchAlertRules.mockImplementation(async () => ({
      rules: [...serverRules],
      count: serverRules.length,
      cap: 30,
    }));
    let nextId = 100;
    createAlertRule.mockImplementation(async (_t: unknown, input: { target: string }) => {
      const created = rule({ id: nextId++, target: input.target });
      serverRules.push(created);
      return { rule: created };
    });
    const p1 = followWallet(A, async () => "sig", TRADER);
    const p2 = followWallet(A, async () => "sig", OTHER);
    await Promise.all([p1, p2]);
    const snap = getFollowsSnapshotForTests();
    expect(snap.byTarget?.has(TRADER.toLowerCase())).toBe(true);
    expect(snap.byTarget?.has(OTHER)).toBe(true);
    expect(snap.count).toBe(2);
  });
});

describe("unfollow", () => {
  it("deletes the indexed repeating rule", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [rule({ id: 5 })], count: 1, cap: 30 });
    await syncFollows(A);
    deleteAlertRule.mockResolvedValue({ deleted: true });
    const state = await unfollowWallet(A, TRADER);
    expect(state).toBe("none");
    expect(deleteAlertRule).toHaveBeenCalledWith("session-token", 5);
  });

  it("treats a 404 as already-unfollowed (another tab got there first)", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [rule({ id: 5 })], count: 1, cap: 30 });
    await syncFollows(A);
    const { AlertsRequestError } = await import("@/lib/alerts/client");
    deleteAlertRule.mockRejectedValue(new AlertsRequestError("not found", 404));
    await expect(unfollowWallet(A, TRADER)).resolves.toBe("none");
  });

  it("is a no-op when nothing is indexed for the target", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [], count: 0, cap: 30 });
    await syncFollows(A);
    await expect(unfollowWallet(A, TRADER)).resolves.toBe("none");
    expect(deleteAlertRule).not.toHaveBeenCalled();
  });
});

describe("mute", () => {
  it("mutes with PATCH enabled:false and the store flips to muted", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [rule({ id: 4 })], count: 1, cap: 30 });
    await syncFollows(A, { claim: true });
    patchAlertRule.mockResolvedValue({ rule: rule({ id: 4, enabled: false }) });
    const { muteWallet } = await import("./useFollowedWallets");
    await expect(muteWallet(A, TRADER)).resolves.toBe("muted");
    expect(patchAlertRule).toHaveBeenCalledWith("session-token", 4, {
      owner: A,
      enabled: false,
    });
  });

  it("is idempotent on an already-muted rule — no second PATCH", async () => {
    fetchAlertRules.mockResolvedValue({
      rules: [rule({ id: 4, enabled: false })],
      count: 1,
      cap: 30,
    });
    await syncFollows(A, { claim: true });
    const { muteWallet } = await import("./useFollowedWallets");
    await expect(muteWallet(A, TRADER)).resolves.toBe("muted");
    expect(patchAlertRule).not.toHaveBeenCalled();
  });
});

describe("the 409 cap refusal", () => {
  it("surfaces the server's message verbatim with atCap set", async () => {
    fetchAlertRules.mockResolvedValue({ rules: [], count: 30, cap: 30 });
    const { AlertsRequestError } = await import("@/lib/alerts/client");
    createAlertRule.mockRejectedValue(
      new AlertsRequestError("Alert limit reached (30 per wallet)", 409, 30),
    );
    await expect(followWallet(A, async () => "sig", TRADER)).rejects.toMatchObject({
      message: "Alert limit reached (30 per wallet)",
      atCap: true,
    });
  });
});
