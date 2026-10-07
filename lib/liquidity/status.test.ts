import { afterEach, describe, expect, it } from "vitest";
import {
  clearStuckLiquidityTransaction,
  liquidityDeadlineMs,
  LIQUIDITY_DEADLINE_MARGIN_MS,
  readLiquidityTransaction,
  resetLiquidityTransactionsForTests,
  writeLiquidityTransaction,
  type LiquidityTransaction,
} from "./pending";
import {
  acknowledgeLiquidityTracking,
  clearsSentAmounts,
  LIQUIDITY_STATUS_COPY,
  NO_LIQUIDITY_TRACKING,
  liquidityStatusView,
  nextLiquidityTracking,
  trackedLiquidityTransactions,
  type LiquidityStatusInput,
  type LiquidityTracking,
} from "./status";

afterEach(() => resetLiquidityTransactionsForTests());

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

/**
 * A surface's line across one action and the next, replayed the way
 * LiquidityModal and NewPositionFlow build it: `sync` is the hook's read of the
 * real stored record, and `moveOn` is what beginAction and Reset call.
 */
describe("a surface's line after an action ends and the next begins", () => {
  type Own = Pick<LiquidityStatusInput, "busy" | "status" | "error" | "txHash" | "handoff">;
  const idleOwn: Own = { busy: false, status: null, error: null, txHash: null, handoff: false };
  const sync = (prev: LiquidityTracking) => nextLiquidityTracking(prev, OWNER, readLiquidityTransaction(OWNER));
  const moveOn = acknowledgeLiquidityTracking;
  const view = (tracking: LiquidityTracking, own: Own) => {
    const { pending, resolved } = trackedLiquidityTransactions(tracking, OWNER);
    return liquidityStatusView({ ...own, pending, resolved, stuck: false });
  };
  /** A send this surface watched from its broadcast to `ending`. */
  function sent(ending: LiquidityTransaction["status"]): LiquidityTracking {
    let tracking = sync(NO_LIQUIDITY_TRACKING);
    writeLiquidityTransaction(record(OLD, "pending"));
    tracking = sync(tracking);
    writeLiquidityTransaction(record(OLD, ending));
    return sync(tracking);
  }

  it("shows the next action's own error after a confirmed deposit, not the old confirmation", () => {
    let tracking = sent("confirmed");
    expect(view(tracking, { ...idleOwn, status: "Liquidity added", txHash: OLD }))
      .toMatchObject({ message: "Liquidity added", hash: OLD });
    // The next click: the wallet prompt is rejected before anything is sent. This
    // used to read "Transaction confirmed" with the old link, and no error.
    tracking = moveOn(tracking);
    expect(view(tracking, { ...idleOwn, error: "User rejected the request." })).toEqual({
      message: null, error: "User rejected the request.", hash: null, canClear: false, confirmedHash: null,
    });
  });

  it("puts a refusal after any other ending on the error line, not that ending's copy", () => {
    for (const ending of ["reverted", "replaced", "dropped"] as const) {
      resetLiquidityTransactionsForTests();
      const tracking = moveOn(sent(ending));
      expect(view(tracking, { ...idleOwn, error: "This token supports at most 6 decimal places" }))
        .toEqual({
          message: null, error: "This token supports at most 6 decimal places", hash: null,
          canClear: false, confirmedHash: null,
        });
    }
  });

  it("shows a refusal after the user cleared a stuck record", () => {
    let tracking = sync(NO_LIQUIDITY_TRACKING);
    const row = record(OLD, "pending");
    writeLiquidityTransaction(row);
    tracking = sync(tracking);
    expect(clearStuckLiquidityTransaction(OWNER, OLD, liquidityDeadlineMs(row) + LIQUIDITY_DEADLINE_MARGIN_MS)).toBe(true);
    tracking = moveOn(sync(tracking));
    const refusal = "Could not read this pool's fee tier, so nothing was submitted. Try again in a moment.";
    expect(view(tracking, { ...idleOwn, error: refusal }).error).toBe(refusal);
  });

  it("shows nothing after a reset, where it showed the old confirmation and its link", () => {
    expect(view(moveOn(sent("confirmed")), idleOwn)).toEqual({
      message: null, error: null, hash: null, canClear: false, confirmedHash: null,
    });
  });

  it("still reports the ending of a record that was pending when the surface moved on", () => {
    let tracking = sync(NO_LIQUIDITY_TRACKING);
    writeLiquidityTransaction(record(OLD, "pending"));
    tracking = moveOn(sync(tracking));
    writeLiquidityTransaction(record(OLD, "confirmed"));
    tracking = sync(tracking);
    expect(view(tracking, idleOwn)).toMatchObject({ message: LIQUIDITY_STATUS_COPY.confirmed, hash: OLD, confirmedHash: OLD });
  });

  it("never drops the surface's own error while an ending is still reported", () => {
    // A refusal raised without starting an action, so nothing moved on.
    const own = "Select a token pair with an existing pool";
    expect(liquidityStatusView({ ...idleOwn, error: own, pending: null, resolved: record(OLD, "confirmed"), stuck: false }))
      .toMatchObject({ message: LIQUIDITY_STATUS_COPY.confirmed, error: own });
    expect(liquidityStatusView({ ...idleOwn, error: own, pending: null, resolved: record(OLD, "dropped"), stuck: false }).error)
      .toBe(own);
    expect(liquidityStatusView({ ...idleOwn, error: own, pending: null, resolved: record(OLD, "cleared"), stuck: false }).error)
      .toBe(own);
  });
});

describe("clearsSentAmounts", () => {
  it("clears what a form sent once that send ends in a way that may mean it went through", () => {
    // A timed-out deposit that later confirmed left its amounts and an enabled
    // Add button behind: one click from the same deposit again.
    for (const ending of ["confirmed", "replaced", "dropped", "cleared"] as const) {
      expect(clearsSentAmounts(record(OLD, ending), OLD)).toBe(true);
    }
  });

  it("keeps the amounts after a revert, for another hash, and while nothing has ended", () => {
    expect(clearsSentAmounts(record(OLD, "reverted"), OLD)).toBe(false);
    expect(clearsSentAmounts(record(NEW, "confirmed"), OLD)).toBe(false);
    expect(clearsSentAmounts(record(OLD, "pending"), OLD)).toBe(false);
    expect(clearsSentAmounts(null, OLD)).toBe(false);
    expect(clearsSentAmounts(record(OLD, "confirmed"), null)).toBe(false);
  });
});
