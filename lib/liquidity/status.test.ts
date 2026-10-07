import { describe, expect, it } from "vitest";
import type { LiquidityTransaction } from "./pending";
import {
  LIQUIDITY_STATUS_COPY,
  NO_LIQUIDITY_TRACKING,
  liquidityStatusView,
  nextLiquidityTracking,
  trackedLiquidityTransactions,
  type LiquidityStatusInput,
} from "./status";

const OWNER = `0x${"aa".repeat(20)}`;
const OTHER_OWNER = `0x${"bb".repeat(20)}`;
const OLD = `0x${"01".repeat(32)}` as const;
const NEW = `0x${"02".repeat(32)}` as const;

const record = (hash: `0x${string}`, status: LiquidityTransaction["status"]): LiquidityTransaction => ({
  owner: OWNER, hash, chainId: 4663, submittedAt: 1, status,
});

describe("nextLiquidityTracking", () => {
  it("never reports an ended record the surface did not watch pending", () => {
    // The stale case: a deposit confirmed yesterday must not greet today's visit
    // with "Transaction confirmed" and a link to yesterday's transaction.
    const tracking = nextLiquidityTracking(NO_LIQUIDITY_TRACKING, OWNER, record(OLD, "confirmed"));
    expect(trackedLiquidityTransactions(tracking, OWNER)).toEqual({ pending: null, resolved: null });
  });

  it("reports the ending of a record it watched pending", () => {
    const watching = nextLiquidityTracking(NO_LIQUIDITY_TRACKING, OWNER, record(NEW, "pending"));
    expect(trackedLiquidityTransactions(watching, OWNER).pending?.hash).toBe(NEW);
    const ended = nextLiquidityTracking(watching, OWNER, record(NEW, "confirmed"));
    expect(trackedLiquidityTransactions(ended, OWNER)).toEqual({ pending: null, resolved: record(NEW, "confirmed") });
  });

  it("starts over when the wallet switches account", () => {
    const watching = nextLiquidityTracking(NO_LIQUIDITY_TRACKING, OWNER, record(NEW, "pending"));
    const switched = nextLiquidityTracking(watching, OTHER_OWNER, null);
    expect(switched.watched).toEqual([]);
    // Back on the first account, the record that ended meanwhile is not reported.
    const back = nextLiquidityTracking(switched, OWNER, record(NEW, "confirmed"));
    expect(trackedLiquidityTransactions(back, OWNER).resolved).toBeNull();
  });

  it("hides another owner's record while the state catches up with a switch", () => {
    const watching = nextLiquidityTracking(NO_LIQUIDITY_TRACKING, OWNER, record(NEW, "pending"));
    expect(trackedLiquidityTransactions(watching, OTHER_OWNER)).toEqual({ pending: null, resolved: null });
  });

  it("returns the same state when nothing changed, so React can skip the render", () => {
    const row = record(NEW, "pending");
    const watching = nextLiquidityTracking(NO_LIQUIDITY_TRACKING, OWNER, row);
    expect(nextLiquidityTracking(watching, OWNER, row)).toBe(watching);
  });
});

describe("liquidityStatusView", () => {
  const idle: LiquidityStatusInput = {
    busy: false, status: null, error: null, txHash: null, handoff: false,
    pending: null, resolved: null, stuck: false,
  };

  it("shows only the running action, and links only its own hash", () => {
    const view = liquidityStatusView({
      ...idle, busy: true, status: "Confirm in your wallet…", resolved: record(OLD, "confirmed"),
    });
    expect(view).toMatchObject({ message: "Confirm in your wallet…", error: null, hash: null });
  });

  it("links the new broadcast, not an older stored one, while the action runs", () => {
    const view = liquidityStatusView({
      ...idle, busy: true, status: LIQUIDITY_STATUS_COPY.pending, txHash: NEW, resolved: record(OLD, "confirmed"),
    });
    expect(view.hash).toBe(NEW);
  });

  it("shows a pending record and its link, from this tab or another", () => {
    const view = liquidityStatusView({ ...idle, pending: record(NEW, "pending") });
    expect(view).toMatchObject({ message: LIQUIDITY_STATUS_COPY.pending, hash: NEW, canClear: false });
  });

  it("offers the clear only for a stuck record", () => {
    const view = liquidityStatusView({ ...idle, pending: record(NEW, "pending"), stuck: true });
    expect(view).toMatchObject({ message: LIQUIDITY_STATUS_COPY.stuck, hash: NEW, canClear: true });
  });

  it("puts a revert on the error line, never in success tone", () => {
    const view = liquidityStatusView({ ...idle, handoff: true, txHash: NEW, resolved: record(NEW, "reverted") });
    expect(view).toMatchObject({ message: null, error: LIQUIDITY_STATUS_COPY.reverted, hash: NEW });
  });

  it("reports a handed-off confirmation and asks for a balance re-read", () => {
    const view = liquidityStatusView({ ...idle, handoff: true, txHash: NEW, resolved: record(NEW, "confirmed") });
    expect(view).toMatchObject({ message: LIQUIDITY_STATUS_COPY.confirmed, hash: NEW, confirmedHash: NEW });
  });

  it("reports the ending of a record resumed after a reload", () => {
    const view = liquidityStatusView({ ...idle, resolved: record(NEW, "confirmed") });
    expect(view).toMatchObject({ message: LIQUIDITY_STATUS_COPY.confirmed, confirmedHash: NEW });
  });

  it("leaves the surface's own success in its own words", () => {
    const view = liquidityStatusView({
      ...idle, status: "Liquidity added", txHash: NEW, resolved: record(NEW, "confirmed"),
    });
    expect(view).toMatchObject({ message: "Liquidity added", hash: NEW, confirmedHash: null });
  });

  it("tells the user to check their wallet after a replacement or a drop, with no link", () => {
    const replaced = liquidityStatusView({ ...idle, handoff: true, txHash: NEW, resolved: record(NEW, "replaced") });
    expect(replaced).toMatchObject({ message: null, error: LIQUIDITY_STATUS_COPY.replaced, hash: null });
    const dropped = liquidityStatusView({ ...idle, handoff: true, txHash: NEW, resolved: record(NEW, "dropped") });
    expect(dropped).toMatchObject({ message: null, error: LIQUIDITY_STATUS_COPY.dropped, hash: null });
  });

  it("goes quiet once the user clears a stuck record", () => {
    const view = liquidityStatusView({ ...idle, handoff: true, txHash: NEW, resolved: record(NEW, "cleared") });
    expect(view).toMatchObject({ message: null, error: null, hash: null, canClear: false });
  });

  it("keeps a handed-off hash visible when tracking is not following it", () => {
    // The wallet switched account after the send: the hook tracks the new owner,
    // but the old hash must not vanish from the surface that sent it.
    const view = liquidityStatusView({ ...idle, handoff: true, txHash: NEW });
    expect(view).toMatchObject({ message: LIQUIDITY_STATUS_COPY.pending, hash: NEW });
  });

  it("shows the surface's own error and leaves the button's state to the caller", () => {
    const view = liquidityStatusView({ ...idle, error: "Could not quote this withdrawal" });
    expect(view).toMatchObject({ message: null, error: "Could not quote this withdrawal", hash: null });
  });
});
