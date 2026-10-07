import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EIP1193Provider } from "viem";
import { useSwapQuote } from "./useSwapQuote";
import { useSwapExecution } from "./useSwapExecution";
import { clearPendingSwap, readPendingSwap, writePendingSwap } from "../execution-recovery";
import type { NestSwapQuote } from "../types";

const harness = vi.hoisted(() => {
  let index = 0;
  let slots: Array<Record<string, unknown>> = [];
  let effects: Array<() => void> = [];
  const equal = (a: unknown, b: unknown[]) => Array.isArray(a) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  return {
    reset() { index = 0; slots = []; effects = []; },
    render<T>(fn: () => T): T { index = 0; effects = []; const value = fn(); for (const effect of effects) effect(); return value; },
    react: {
      useState<T>(initial: T) { const i = index++; slots[i] ??= { value: initial }; return [slots[i].value as T,
        (next: T | ((p: T) => T)) => { slots[i].value = typeof next === "function" ? (next as (p: T) => T)(slots[i].value as T) : next; }] as const; },
      useRef<T>(initial: T) { const i = index++; slots[i] ??= { current: initial }; return slots[i] as { current: T }; },
      useCallback<T>(fn: T, deps: unknown[]) { const i = index++; if (!slots[i] || !equal(slots[i].deps, deps)) slots[i] = { fn, deps }; return slots[i].fn as T; },
      useEffect(fn: () => void | (() => void), deps: unknown[]) { const i = index++; if (!slots[i] || !equal(slots[i].deps, deps)) effects.push(() => {
        (slots[i]?.cleanup as (() => void) | undefined)?.(); slots[i] = { deps, cleanup: fn() };
      }); },
    },
  };
});
const api = vi.hoisted(() => ({ fetchQuote: vi.fn(), requestExecution: vi.fn(), reportSubmission: vi.fn(), advancePlan: vi.fn(), fetchSwapStatus: vi.fn() }));
vi.mock("react", () => harness.react);
vi.mock("../client", () => ({ ...api, SwapClientError: class extends Error {} }));
vi.mock("@/lib/social/client", () => ({ ensureWalletSession: async () => "session" }));

const WALLET = "0x1111111111111111111111111111111111111111";
const HASH = `0x${"ab".repeat(32)}`;
const quote = { quoteId: "quote-100", sourceChainId: 4663 } as NestSwapQuote;
const action = { id: "action-1", swapId: "swap-1", kind: "SEND_TRANSACTION", chainId: 4663,
  label: "Swap", transaction: { to: WALLET, data: "0x1234", value: "0", chainId: 4663 } };
const providerRequest = vi.fn(async ({ method }: { method: string }) => method === "eth_chainId" ? "0x1237" : HASH);
const provider = { request: providerRequest } as unknown as EIP1193Provider;
beforeEach(() => {
  harness.reset(); vi.useFakeTimers(); vi.clearAllMocks();
  providerRequest.mockImplementation(async ({ method }) => method === "eth_chainId" ? "0x1237" : HASH);
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, _options: unknown, run: (lock: unknown) => Promise<void>) => run({}) } });
  const store = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } });
  api.requestExecution.mockResolvedValue({ swapId: "swap-1", status: "AWAITING_SWAP_SIGNATURE", action });
  api.fetchSwapStatus.mockResolvedValue({ swapId: "swap-1", status: "SOURCE_TRANSACTION_PENDING" });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("swap quote freshness", () => {
  it("invalidates a quote synchronously throughout the debounce interval", async () => {
    const input = { swapper: WALLET as `0x${string}`, tokenIn: WALLET as `0x${string}`, tokenOut: "0x2222222222222222222222222222222222222222" as `0x${string}`,
      tokenInChainId: 4663, tokenOutChainId: 4663, amount: "100" };
    api.fetchQuote.mockResolvedValue({ quote });
    harness.render(() => useSwapQuote(input));
    await vi.advanceTimersByTimeAsync(400);
    expect(harness.render(() => useSwapQuote(input)).quote?.quoteId).toBe("quote-100");
    const changed = harness.render(() => useSwapQuote({ ...input, amount: "1" }));
    expect(changed.quote).toBeNull(); expect(changed.loading).toBe(true);
    expect(api.fetchQuote).toHaveBeenCalledTimes(1);
  });
});

describe("broadcast recovery", () => {
  it("ignores a delayed wallet-lock grant after the connected wallet changes", async () => {
    let grant!: () => Promise<void>;
    vi.stubGlobal("navigator", { locks: { request: (_name: string, _options: unknown, run: (lock: unknown) => Promise<void>) =>
      new Promise<void>((resolve, reject) => { grant = async () => { try { await run({}); resolve(); } catch (error) { reject(error); } }; }) } });
    const running = harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    await vi.waitFor(() => expect(grant).toBeTypeOf("function"));
    const other = "0x2222222222222222222222222222222222222222";
    harness.render(() => useSwapExecution(provider, other));
    await grant(); await running;
    expect(api.requestExecution).not.toHaveBeenCalled();
    expect(readPendingSwap(WALLET)).toBeNull();
    expect(harness.render(() => useSwapExecution(provider, other)).state.phase).toBe("idle");
  });
  it("retains a signature-only active plan when the next action waits for bridging", async () => {
    api.requestExecution.mockResolvedValue({ swapId: "swap-1", planId: "plan-1", status: "AWAITING_PERMIT_SIGNATURE",
      action: { kind: "SIGN_TYPED_DATA", id: "plan-1:0", swapId: "swap-1", chainId: 4663, purpose: "PERMIT2", label: "Sign permit",
        typedData: { domain: { name: "Permit2", chainId: 4663 }, types: { Permit: [{ name: "amount", type: "uint256" }] }, values: { amount: "1000" } } } });
    api.advancePlan.mockResolvedValue({ swapId: "swap-1", planId: "plan-1", status: "BRIDGE_PENDING",
      action: { kind: "WAIT_FOR_BRIDGE", id: "wait", swapId: "swap-1", label: "Bridging" } });
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    expect(readPendingSwap(WALLET)).toMatchObject({ swapId: "swap-1", planId: "plan-1", preparing: false });
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.phase).toBe("polling");
  });
  it("does not sign a plan that cannot be persisted for recovery", async () => {
    const setItem = window.localStorage.setItem;
    let writes = 0;
    window.localStorage.setItem = (key, value) => { if (++writes > 1) throw new Error("storage unavailable"); setItem(key, value); };
    api.requestExecution.mockResolvedValue({ swapId: "swap-1", planId: "plan-1", status: "AWAITING_PERMIT_SIGNATURE",
      action: { kind: "SIGN_TYPED_DATA", id: "plan-1:0", swapId: "swap-1", chainId: 4663, purpose: "PERMIT2", label: "Sign permit",
        typedData: { domain: { name: "Permit2", chainId: 4663 }, types: { Permit: [{ name: "amount", type: "uint256" }] }, values: { amount: "1000" } } } });
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_signTypedData_v4")).toHaveLength(0);
    expect(api.advancePlan).not.toHaveBeenCalled();
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.phase).toBe("failed");
    expect(readPendingSwap(WALLET)).toBeNull();
  });
  it("ignores an old poll when its wallet-lock grant arrives after a wallet change", async () => {
    writePendingSwap({ walletAddress: WALLET, quoteId: quote.quoteId, quote, swapId: action.swapId, planId: null,
      sourceHash: HASH });
    let grant!: () => Promise<void>;
    vi.stubGlobal("navigator", { locks: { request: (_name: string, _options: unknown, run: (lock: unknown) => Promise<void>) =>
      new Promise<void>((resolve, reject) => { grant = async () => { try { await run({}); resolve(); } catch (error) { reject(error); } }; }) } });
    harness.render(() => useSwapExecution(provider, WALLET));
    await vi.advanceTimersByTimeAsync(2500);
    expect(grant).toBeTypeOf("function");
    const other = "0x2222222222222222222222222222222222222222";
    writePendingSwap({ walletAddress: other, quoteId: "other-quote", quote, swapId: "other-swap", planId: null, sourceHash: HASH });
    harness.render(() => useSwapExecution(provider, other));
    await grant();
    expect(api.fetchSwapStatus).not.toHaveBeenCalled();
    expect(readPendingSwap(other)?.swapId).toBe("other-swap");
    expect(harness.render(() => useSwapExecution(provider, other)).state.swapId).toBe("other-swap");
  });
  it("does not create an ambiguous broadcast when network switching fails before sending", async () => {
    providerRequest.mockRejectedValue(new Error("unknown chain"));
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    expect(readPendingSwap(WALLET)).toBeNull();
    const failed = harness.render(() => useSwapExecution(provider, WALLET));
    expect(failed.state.phase).toBe("failed"); expect(failed.needsHash).toBe(false);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(0);
  });
  it("reserves the action before opening the wallet and prevents concurrent starts", async () => {
    let resolveSend!: (value: string) => void;
    providerRequest.mockImplementation(async ({ method }) => {
      if (method !== "eth_sendTransaction") return "0x1237";
      expect(readPendingSwap(WALLET)?.awaitingBroadcast?.id).toBe(action.id);
      return new Promise<string>((resolve) => { resolveSend = resolve; });
    });
    const hook = harness.render(() => useSwapExecution(provider, WALLET));
    const first = hook.start(quote.quoteId, quote);
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"));
    await hook.start("another-quote", quote);
    resolveSend(HASH);
    api.reportSubmission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" });
    await first;
    expect(api.requestExecution).toHaveBeenCalledTimes(1);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(1);
  });
  it("does not resend an ambiguous wallet action after reload and accepts a recovery hash", async () => {
    writePendingSwap({ walletAddress: WALLET, quoteId: quote.quoteId, quote, swapId: action.swapId, planId: null,
      awaitingBroadcast: action as never });
    harness.render(() => useSwapExecution(provider, WALLET));
    await vi.advanceTimersByTimeAsync(2500);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(0);
    const resumed = harness.render(() => useSwapExecution(provider, WALLET));
    expect(resumed.needsHash).toBe(true);
    api.reportSubmission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" });
    await resumed.recoverBroadcast(HASH);
    await vi.advanceTimersByTimeAsync(2500);
    expect(api.reportSubmission).toHaveBeenCalledWith(action.swapId, expect.objectContaining({ actionId: action.id, transactionHash: HASH }), WALLET);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(0);
    expect(readPendingSwap(WALLET)?.awaitingBroadcast).toBeUndefined();
  });
  it("refuses a queued transaction when another tab owns the wallet lock", async () => {
    vi.stubGlobal("navigator", { locks: { request: async (_name: string, _options: unknown, run: (lock: unknown) => Promise<void>) => run(null) } });
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    expect(api.requestExecution).not.toHaveBeenCalled();
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(0);
  });
  it("keeps the returned hash in memory when its storage write fails", async () => {
    const setItem = window.localStorage.setItem;
    let writes = 0;
    window.localStorage.setItem = (key, value) => { if (++writes > 2) throw new Error("storage unavailable"); setItem(key, value); };
    api.reportSubmission.mockRejectedValue(new Error("offline"));
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    expect(readPendingSwap(WALLET)?.awaitingBroadcast).toBeDefined();
    api.reportSubmission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(api.reportSubmission).toHaveBeenCalledTimes(2);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(1);
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.sourceHash).toBe(HASH);
  });
  it("does not treat an unrelated reverted transaction as approval recovery", async () => {
    const approval = { ...action, approval: { token: WALLET, spender: WALLET, unlimited: false } };
    writePendingSwap({ walletAddress: WALLET, quoteId: quote.quoteId, quote, swapId: approval.swapId, planId: null,
      awaitingBroadcast: approval as never });
    providerRequest.mockImplementation(async ({ method }) => {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_getTransactionByHash") return { from: WALLET, to: WALLET, input: "0xbeef", value: "0x0", chainId: "0x1237" } as never;
      if (method === "eth_getTransactionReceipt") return { status: "0x0" } as never;
      return HASH;
    });
    harness.render(() => useSwapExecution(provider, WALLET));
    await harness.render(() => useSwapExecution(provider, WALLET)).recoverBroadcast(HASH);
    await vi.advanceTimersByTimeAsync(2500);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_getTransactionReceipt")).toHaveLength(0);
    expect(api.requestExecution).not.toHaveBeenCalled();
    expect(readPendingSwap(WALLET)?.awaitingBroadcast).toBeDefined();
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.phase).toBe("polling");
  });
  it("refreshes newer cross-tab pending state before an old terminal poll can clear it", async () => {
    api.reportSubmission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" });
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    const original = readPendingSwap(WALLET)!;
    clearPendingSwap(WALLET, original);
    const next = { walletAddress: WALLET, quoteId: "next-quote", quote, swapId: "next-swap", planId: null,
      awaitingBroadcast: { ...action, id: "next-action", swapId: "next-swap" } as never };
    writePendingSwap(next);
    api.fetchSwapStatus.mockResolvedValue({ swapId: action.swapId, status: "COMPLETED" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(api.fetchSwapStatus).not.toHaveBeenCalled();
    expect(readPendingSwap(WALLET)?.swapId).toBe(next.swapId);
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.swapId).toBe(next.swapId);
  });
  it("keeps a pending execution active when another start is attempted", async () => {
    api.reportSubmission.mockRejectedValue(new Error("offline"));
    const hook = harness.render(() => useSwapExecution(provider, WALLET));
    await hook.start(quote.quoteId, quote);
    await harness.render(() => useSwapExecution(provider, WALLET)).start("another-quote", quote);
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.phase).toBe("polling");
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(1);
  });
  it("saves a hash returned after switching wallets under the initiating wallet", async () => {
    let resolveSend!: (value: string) => void;
    providerRequest.mockImplementation(async ({ method }) => method === "eth_sendTransaction"
      ? new Promise<string>((resolve) => { resolveSend = resolve; }) : "0x1237");
    const running = harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    await vi.waitFor(() => expect(resolveSend).toBeTypeOf("function"));
    const other = "0x2222222222222222222222222222222222222222";
    harness.render(() => useSwapExecution(provider, other));
    resolveSend(HASH);
    await running;
    expect(readPendingSwap(WALLET)?.broadcast?.hash).toBe(HASH);
    expect(readPendingSwap(other)).toBeNull();
    expect(api.reportSubmission).not.toHaveBeenCalled();
    expect(harness.render(() => useSwapExecution(provider, other)).state.phase).toBe("idle");
    providerRequest.mockImplementation(async ({ method }) => method === "eth_chainId" ? "0x1237" : HASH);
  });
  it("waits for terminal settlement even when a plan action says COMPLETE", async () => {
    api.reportSubmission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" });
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    api.fetchSwapStatus.mockResolvedValue({ swapId: "swap-1", status: "DESTINATION_TRANSACTION_CONFIRMED",
      action: { kind: "COMPLETE", id: "done", swapId: "swap-1", label: "Swap complete" } });
    await vi.advanceTimersByTimeAsync(2500);
    expect(harness.render(() => useSwapExecution(provider, WALLET)).state.phase).toBe("polling");
    expect(readPendingSwap(WALLET)).not.toBeNull();
  });
  it("persists before reporting, keeps a report failure pending, and retries without broadcasting", async () => {
    api.reportSubmission.mockImplementation(async () => {
      expect(readPendingSwap(WALLET)?.broadcast?.hash).toBe(HASH);
      throw new Error("report unavailable");
    });
    const hook = harness.render(() => useSwapExecution(provider, WALLET));
    await hook.start(quote.quoteId, quote);
    const pending = harness.render(() => useSwapExecution(provider, WALLET));
    expect(pending.state.phase).toBe("polling"); expect(pending.state.sourceHash).toBe(HASH);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(1);
    expect(providerRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "eth_sendTransaction",
      params: [expect.objectContaining({ chainId: "0x1237" })] }));
    api.reportSubmission.mockResolvedValue({ swapId: "swap-1", status: "SOURCE_TRANSACTION_SUBMITTED" });
    await vi.advanceTimersByTimeAsync(2500);
    expect(api.reportSubmission).toHaveBeenCalledTimes(2);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(1);
  });
  it("restores the saved broadcast after a fresh mount and reports it without another wallet send", async () => {
    api.reportSubmission.mockRejectedValue(new Error("offline"));
    await harness.render(() => useSwapExecution(provider, WALLET)).start(quote.quoteId, quote);
    vi.clearAllTimers(); harness.reset();
    api.reportSubmission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" });
    const restored = harness.render(() => useSwapExecution(provider, WALLET));
    await vi.advanceTimersByTimeAsync(2500);
    expect(restored.quote).toBeNull(); // effect restores on the following render
    expect(harness.render(() => useSwapExecution(provider, WALLET)).quote?.quoteId).toBe(quote.quoteId);
    expect(providerRequest.mock.calls.filter(([p]) => p.method === "eth_sendTransaction")).toHaveLength(1);
    expect(api.reportSubmission).toHaveBeenLastCalledWith("swap-1", expect.objectContaining({ transactionHash: HASH }), WALLET);
  });
});
