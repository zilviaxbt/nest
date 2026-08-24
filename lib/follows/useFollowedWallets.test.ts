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
  it("drops wallet A's sync reply once wallet B owns the store", async () => {
    let resolveA!: (v: unknown) => void;
    fetchAlertRules.mockImplementationOnce(
      () => new Promise((r) => (resolveA = r)),
    );
    const syncA = syncFollows(A); // in flight for A…
    fetchAlertRules.mockResolvedValueOnce({ rules: [], count: 0, cap: 30 });
    await syncFollows(B); // …B takes over…
    resolveA({ rules: [rule({ id: 1 })], count: 1, cap: 30 }); // …then A lands
    await syncA;
    // B's empty map must survive; A's rules must not be attributed to B.
    const { useFollowedWallets: _u, ...mod } = await import("./useFollowedWallets");
    void _u;
    void mod;
    fetchAlertRules.mockResolvedValue({ rules: [], count: 0, cap: 30 });
    createAlertRule.mockResolvedValue({ rule: rule({ id: 2, owner: B }) });
    await followWallet(B, async () => "sig", TRADER);
    // If A's reply had landed, the reconcile would have found rule id 1 and
    // skipped this create.
    expect(createAlertRule).toHaveBeenCalledTimes(1);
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
