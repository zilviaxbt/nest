import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EIP1193Provider } from "viem";
import type { SendTransactionAction, SignTypedDataAction, SwapAction } from "../actions";

/**
 * useSwapExecution runs in a node test environment with no DOM and no
 * renderer, so — like the other hook tests here — these tests stand up a
 * minimal React (state, refs, callbacks memoized on deps, effects) and drive
 * the hook against a fake EIP-1193 provider that records every request.
 *
 * The contract under test (a money path): an execution belongs to the wallet
 * that started it. Its quote, fee tier, permit and recipient were built for
 * that wallet, so after an account switch the newly connected wallet is never
 * asked to sign or send any of it; the execution stops with nothing sent.
 */
const harness = vi.hoisted(() => {
  type EffectSlot = {
    kind: "effect";
    deps: unknown[] | undefined;
    create: () => void | (() => void);
    cleanup: (() => void) | undefined;
  };
  type RefSlot = { kind: "ref"; ref: { current: unknown } };
  type StateSlot = { kind: "state"; value: unknown };
  type CallbackSlot = { kind: "callback"; fn: unknown; deps: unknown[] };
  type Slot = EffectSlot | RefSlot | StateSlot | CallbackSlot;

  let slots: Slot[] = [];
  let cursor = 0;
  let pending: Array<() => void> = [];

  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) =>
    !prev ||
    !next ||
    prev.length !== next.length ||
    next.some((d, j) => !Object.is(d, prev[j]));

  function useState<T>(initial: T): [T, (next: T | ((prev: T) => T)) => void] {
    const i = cursor++;
    if (!slots[i]) slots[i] = { kind: "state", value: initial };
    const slot = slots[i] as StateSlot;
    const set = (next: T | ((prev: T) => T)) => {
      slot.value =
        typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
    };
    return [slot.value as T, set];
  }

  function useRef<T>(initial: T): { current: T } {
    const i = cursor++;
    if (!slots[i]) slots[i] = { kind: "ref", ref: { current: initial } };
    return (slots[i] as RefSlot).ref as { current: T };
  }

  function useCallback<T>(fn: T, deps: unknown[]): T {
    const i = cursor++;
    const prev = slots[i] as CallbackSlot | undefined;
    if (prev && !depsChanged(prev.deps, deps)) return prev.fn as T;
    slots[i] = { kind: "callback", fn, deps };
    return fn;
  }

  function useEffect(create: () => void | (() => void), deps?: unknown[]) {
    const i = cursor++;
    const prev = slots[i] as EffectSlot | undefined;
    if (!prev) slots[i] = { kind: "effect", deps: undefined, create, cleanup: undefined };
    const slot = slots[i] as EffectSlot;
    if (prev && !depsChanged(prev.deps, deps)) return;
    pending.push(() => {
      slot.cleanup?.();
      slot.create = create;
      const cleanup = create();
      slot.deps = deps;
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    });
  }

  /** Render, then flush effects like a commit would; returns the hook's value. */
  function render<T>(hook: () => T): T {
    cursor = 0;
    pending = [];
    const out = hook();
    for (const flush of pending) flush();
    pending = [];
    return out;
  }

  /** Run every live cleanup and drop all state, like a real unmount. */
  function unmount() {
    for (const slot of slots) {
      if (slot.kind === "effect") slot.cleanup?.();
    }
    slots = [];
    cursor = 0;
    pending = [];
  }

  return { useState, useRef, useCallback, useEffect, render, unmount };
});

vi.mock("react", () => ({
  useState: harness.useState,
  useRef: harness.useRef,
  useCallback: harness.useCallback,
  useEffect: harness.useEffect,
}));

const client = vi.hoisted(() => {
  class SwapClientError extends Error {
    readonly code: string;
    constructor(body: { error: string; code: string }) {
      super(body.error);
      this.code = body.code;
    }
  }
  return {
    requestExecution: vi.fn(),
    reportSubmission: vi.fn(),
    advancePlan: vi.fn(),
    fetchSwapStatus: vi.fn(),
    SwapClientError,
  };
});
vi.mock("../client", () => client);

import { useSwapExecution, WALLET_CHANGED_MESSAGE } from "./useSwapExecution";

const WALLET_A = "0x00000000000000000000000000000000000000Aa";
const WALLET_B = "0x00000000000000000000000000000000000000b2";
const ROUTER = "0x00000000000000000000000000000000000000e7" as const;
const CHAIN = 4663;

const swapTx = (approval = false): SendTransactionAction => ({
  kind: "SEND_TRANSACTION",
  id: approval ? "act-approve" : "act-swap",
  swapId: "swap-1",
  label: approval ? "Approve" : "Swap",
  chainId: CHAIN,
  transaction: { to: ROUTER, data: "0x1234", value: approval ? "0" : "500000000000000000", chainId: CHAIN },
  ...(approval ? { approval: { token: "USDG", spender: ROUTER, unlimited: false } } : {}),
});

const permit = (): SignTypedDataAction => ({
  kind: "SIGN_TYPED_DATA",
  id: "act-permit",
  swapId: "swap-1",
  label: "Permit",
  chainId: CHAIN,
  purpose: "PERMIT2",
  typedData: { domain: { name: "Permit2", chainId: CHAIN }, types: {}, values: {}, primaryType: "PermitSingle" },
});

const executeReply = (action: SwapAction) => ({ swapId: "swap-1", status: "AWAITING_ACTION", action });

/** A fake wallet that records every request; receipts can be held back. */
function fakeWallet() {
  const requests: Array<{ method: string; params?: unknown[] }> = [];
  let receipt: { status: string } | null = { status: "0x1" };
  const provider = {
    request: vi.fn(async ({ method, params }: { method: string; params?: unknown[] }) => {
      requests.push({ method, params });
      switch (method) {
        case "eth_chainId":
          return `0x${CHAIN.toString(16)}`;
        case "eth_sendTransaction":
          return `0x${"ab".repeat(32)}`;
        case "eth_getTransactionReceipt":
          return receipt;
        case "eth_signTypedData_v4":
          return `0x${"cd".repeat(65)}`;
        default:
          throw new Error(`unexpected wallet request ${method}`);
      }
    }),
  };
  return {
    provider: provider as unknown as EIP1193Provider,
    sends: () => requests.filter((r) => r.method === "eth_sendTransaction"),
    signs: () => requests.filter((r) => r.method === "eth_signTypedData_v4"),
    holdReceipt: () => {
      receipt = null;
    },
    releaseReceipt: () => {
      receipt = { status: "0x1" };
    },
  };
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("useSwapExecution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const fn of [client.requestExecution, client.reportSubmission, client.advancePlan, client.fetchSwapStatus]) {
      fn.mockReset();
    }
    client.reportSubmission.mockResolvedValue({ status: "SUBMITTED" });
    client.fetchSwapStatus.mockResolvedValue({ status: "SUBMITTED" });
  });

  afterEach(() => {
    harness.unmount();
    vi.useRealTimers();
  });

  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it("control: with no switch, the swap is sent from the wallet that started it", async () => {
    const wallet = fakeWallet();
    client.requestExecution.mockResolvedValue(executeReply(swapTx()));
    const hook = harness.render(() => useSwapExecution(wallet.provider, WALLET_A));

    await hook.start("qA");
    await flush();

    expect(wallet.sends()).toHaveLength(1);
    expect((wallet.sends()[0]!.params![0] as { from: string }).from).toBe(WALLET_A);
    expect(client.reportSubmission).toHaveBeenCalledTimes(1);
  });

  it("a switch while the execute request is out sends nothing from either wallet", async () => {
    const wallet = fakeWallet();
    const reply = deferred<ReturnType<typeof executeReply>>();
    client.requestExecution.mockReturnValueOnce(reply.promise);
    const hook = harness.render(() => useSwapExecution(wallet.provider, WALLET_A));

    const started = hook.start("qA");
    await flush();
    expect(client.requestExecution).toHaveBeenCalledWith({ quoteId: "qA", walletAddress: WALLET_A });

    harness.render(() => useSwapExecution(wallet.provider, WALLET_B)); // account switch
    reply.resolve(executeReply(swapTx()));
    await started;
    await flush();

    expect(wallet.sends()).toHaveLength(0);
    const after = harness.render(() => useSwapExecution(wallet.provider, WALLET_B));
    expect(after.state.phase).toBe("failed");
    expect(after.state.error).toBe(WALLET_CHANGED_MESSAGE);
    expect(client.reportSubmission).not.toHaveBeenCalled();
  });

  it("a switch during the approval wait never sends the swap from the new wallet", async () => {
    const wallet = fakeWallet();
    wallet.holdReceipt();
    client.requestExecution
      .mockResolvedValueOnce(executeReply(swapTx(true))) // approval first
      .mockResolvedValueOnce(executeReply(swapTx())); // then the swap
    const hook = harness.render(() => useSwapExecution(wallet.provider, WALLET_A));

    const started = hook.start("qA");
    await flush();
    expect(wallet.sends()).toHaveLength(1); // the approval, from A
    expect((wallet.sends()[0]!.params![0] as { from: string }).from).toBe(WALLET_A);

    harness.render(() => useSwapExecution(wallet.provider, WALLET_B)); // switch while it mines
    wallet.releaseReceipt();
    await vi.advanceTimersByTimeAsync(3000);
    await started;
    await flush();

    expect(wallet.sends()).toHaveLength(1); // still only the approval
    const after = harness.render(() => useSwapExecution(wallet.provider, WALLET_B));
    expect(after.state.phase).toBe("failed");
    expect(after.state.error).toBe(WALLET_CHANGED_MESSAGE);
  });

  it("a switch before a permit signature never asks the new wallet to sign", async () => {
    const wallet = fakeWallet();
    const reply = deferred<ReturnType<typeof executeReply>>();
    client.requestExecution.mockReturnValueOnce(reply.promise);
    const hook = harness.render(() => useSwapExecution(wallet.provider, WALLET_A));

    const started = hook.start("qA");
    await flush();
    harness.render(() => useSwapExecution(wallet.provider, WALLET_B));
    reply.resolve(executeReply(permit()));
    await started;
    await flush();

    expect(wallet.signs()).toHaveLength(0);
    expect(harness.render(() => useSwapExecution(wallet.provider, WALLET_B)).state.error).toBe(
      WALLET_CHANGED_MESSAGE,
    );
  });

  it("the same wallet in a different letter case is not a switch", async () => {
    const wallet = fakeWallet();
    const reply = deferred<ReturnType<typeof executeReply>>();
    client.requestExecution.mockReturnValueOnce(reply.promise);
    const hook = harness.render(() => useSwapExecution(wallet.provider, WALLET_A));

    const started = hook.start("qA");
    await flush();
    const lower = WALLET_A.toLowerCase();
    harness.render(() => useSwapExecution(wallet.provider, lower));
    reply.resolve(executeReply(swapTx()));
    await started;
    await flush();

    expect(wallet.sends()).toHaveLength(1);
    expect((wallet.sends()[0]!.params![0] as { from: string }).from).toBe(lower);
  });
});
