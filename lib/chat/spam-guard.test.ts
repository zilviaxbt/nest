import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetMemoryRateLimits } from "@/lib/rate-limit";

import {
  DUPLICATE_ALLOWED_REPEATS,
  STRIKES_BEFORE_MUTE,
  checkDuplicate,
  isTempMuted,
  registerSpamStrike,
  resetSpamGuardMemory,
} from "./spam-guard";

// No REDIS_URL in tests → both the guard and lib/rate-limit run on their
// in-memory fallbacks, which is the single-instance production reality too.

const WALLET = "0xAbCd000000000000000000000000000000000001";

beforeEach(() => {
  resetSpamGuardMemory();
  resetMemoryRateLimits();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("checkDuplicate", () => {
  it("allows the first repeats, blocks past the budget", async () => {
    for (let i = 0; i < DUPLICATE_ALLOWED_REPEATS; i++) {
      expect(await checkDuplicate(WALLET, "buy the dip")).toBe("ok");
    }
    expect(await checkDuplicate(WALLET, "buy the dip")).toBe("duplicate");
  });

  it("compares case- and whitespace-insensitively", async () => {
    await checkDuplicate(WALLET, "Buy  The Dip");
    await checkDuplicate(WALLET, "buy the dip ");
    expect(await checkDuplicate(WALLET, "BUY THE DIP")).toBe("duplicate");
  });

  it("a different message resets the run", async () => {
    await checkDuplicate(WALLET, "gm");
    await checkDuplicate(WALLET, "gm");
    expect(await checkDuplicate(WALLET, "gn")).toBe("ok");
    expect(await checkDuplicate(WALLET, "gm")).toBe("ok");
  });

  it("wallets are independent", async () => {
    const other = "0xAbCd000000000000000000000000000000000002";
    await checkDuplicate(WALLET, "same");
    await checkDuplicate(WALLET, "same");
    expect(await checkDuplicate(other, "same")).toBe("ok");
  });
});

describe("registerSpamStrike / isTempMuted", () => {
  it("stays unmuted within the strike budget, mutes past it", async () => {
    for (let i = 0; i < STRIKES_BEFORE_MUTE; i++) {
      expect(await registerSpamStrike(WALLET)).toBe(false);
    }
    expect(await isTempMuted(WALLET)).toBe(false);
    expect(await registerSpamStrike(WALLET)).toBe(true);
    expect(await isTempMuted(WALLET)).toBe(true);
  });

  it("mute is per-wallet", async () => {
    for (let i = 0; i <= STRIKES_BEFORE_MUTE; i++) await registerSpamStrike(WALLET);
    expect(await isTempMuted("0xAbCd000000000000000000000000000000000003")).toBe(false);
  });
});
