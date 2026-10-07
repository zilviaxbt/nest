"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { stringToHex, type EIP1193Provider } from "viem";
import type { SwapAction, TypedDataPayload, WalletTransactionRequest } from "../actions";
import type { NestSwapQuote, NestSwapStatus } from "../types";
import { ensureWalletSession } from "@/lib/social/client";
import { clearPendingSwap, readPendingSwap, pendingSwapSnapshot, writePendingSwap, withSwapWalletLock, type PendingSwapExecution } from "../execution-recovery";
import { buildSignTypedDataV4Payload } from "../typed-data";
import {
  advancePlan,
  fetchSwapStatus,
  reportSubmission,
  requestExecution,
  SwapClientError,
} from "../client";

export type ExecutionPhase =
  | "idle"
  | "running"
  | "awaiting-wallet"
  | "polling"
  | "completed"
  | "failed";

export interface ExecutionState {
  phase: ExecutionPhase;
  status: NestSwapStatus | null;
  currentAction: SwapAction | null;
  swapId: string | null;
  planId: string | null;
  error: string | null;
  sourceHash?: string;
  destinationHash?: string;
  actualAmountOut?: string;
}

const TERMINAL: NestSwapStatus[] = ["COMPLETED", "FAILED", "CANCELLED", "QUOTE_EXPIRED"];

function toHex(value?: string): string | undefined {
  if (value === undefined) return undefined;
  try {
    return `0x${BigInt(value).toString(16)}`;
  } catch {
    return undefined;
  }
}

// primaryType + v4 payload construction live in lib/swap/typed-data.ts — the
// payload builder carries the EIP712Domain injection a production incident
// proved load-bearing (see that module's doc).

async function switchChain(provider: EIP1193Provider, chainId: number): Promise<void> {
  const hex = `0x${chainId.toString(16)}`;
  const current = (await provider.request({ method: "eth_chainId" })) as string;
  if (current?.toLowerCase() === hex.toLowerCase()) return;
  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: hex }],
  } as never);
}

async function sendTransaction(
  provider: EIP1193Provider,
  from: string,
  tx: WalletTransactionRequest
): Promise<`0x${string}`> {
  const params: Record<string, string> = { from, to: tx.to, chainId: `0x${tx.chainId.toString(16)}` };
  if (tx.data) params.data = tx.data;
  const value = toHex(tx.value);
  if (value && value !== "0x0") params.value = value;
  const gas = toHex(tx.gas);
  if (gas) params.gas = gas;
  const hash = (await provider.request({
    method: "eth_sendTransaction",
    params: [params],
  } as never)) as `0x${string}`;
  return hash;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Polls for a transaction receipt (used for approval transactions that must
 * mine before the swap can be built). Throws if the transaction reverts or the
 * wait times out. Bails early when the execution has been cancelled/reset.
 */
async function waitForReceipt(
  provider: EIP1193Provider,
  hash: `0x${string}`,
  isCancelled: () => boolean,
  intervalMs = 3000,
  maxAttempts = 80
): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (isCancelled()) return;
    const receipt = (await provider.request({
      method: "eth_getTransactionReceipt",
      params: [hash],
    } as never)) as { status?: string } | null;
    if (receipt) {
      if (receipt.status !== undefined && receipt.status !== "0x1") {
        throw new SwapClientError({ code: "TRANSACTION_REVERTED", error: "The approval transaction failed on-chain.", retryable: false, correlationId: "" });
      }
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error("Timed out waiting for the approval to confirm.");
}

async function verifyApprovalHash(provider: EIP1193Provider, from: string,
  action: Extract<SwapAction, { kind: "SEND_TRANSACTION" }>, hash: `0x${string}`): Promise<void> {
  const chain = await provider.request({ method: "eth_chainId" }) as string;
  const transaction = await provider.request({ method: "eth_getTransactionByHash", params: [hash] } as never) as
    { from?: string; to?: string; input?: string; data?: string; value?: string; chainId?: string } | null;
  if (!transaction) throw new Error("Waiting for the approval transaction to appear.");
  if (BigInt(chain) !== BigInt(action.chainId) ||
      (transaction.chainId !== undefined && BigInt(transaction.chainId) !== BigInt(action.chainId)) ||
      transaction.from?.toLowerCase() !== from.toLowerCase() ||
      transaction.to?.toLowerCase() !== action.transaction.to.toLowerCase() ||
      (transaction.input ?? transaction.data ?? "0x").toLowerCase() !== (action.transaction.data ?? "0x").toLowerCase() ||
      BigInt(transaction.value ?? "0") !== BigInt(action.transaction.value ?? "0")) {
    throw new Error("That transaction does not match the issued approval. Check the hash in your wallet activity.");
  }
}

async function signTypedData(
  provider: EIP1193Provider,
  from: string,
  td: TypedDataPayload
): Promise<`0x${string}`> {
  const payload = buildSignTypedDataV4Payload(td);
  const sig = (await provider.request({
    method: "eth_signTypedData_v4",
    params: [from, JSON.stringify(payload)],
  } as never)) as `0x${string}`;
  return sig;
}

const INITIAL: ExecutionState = {
  phase: "idle",
  status: null,
  currentAction: null,
  swapId: null,
  planId: null,
  error: null,
};

/**
 * Generic action runner. Executes exactly the action returned by the backend,
 * requesting explicit wallet confirmation for every signature/transaction, and
 * survives refresh by resuming from server status.
 */
export function useSwapExecution(
  provider: EIP1193Provider | null,
  walletAddress: string | null
) {
  const [state, setState] = useState<ExecutionState>(INITIAL);
  const [executionQuote, setExecutionQuote] = useState<NestSwapQuote | null>(null);
  const pending = useRef<PendingSwapExecution | null>(null);
  const quoteSnapshot = useRef<NestSwapQuote | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelled = useRef(false);
  const context = useRef({ provider, walletAddress, generation: 0 });
  if (context.current.provider !== provider || context.current.walletAddress !== walletAddress) {
    context.current = { provider, walletAddress, generation: context.current.generation + 1 };
  }
  const generation = context.current.generation;

  const stopPolling = useCallback(() => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    pollTimer.current = null;
  }, []);

  const reset = useCallback(() => {
    if (pending.current) return;
    cancelled.current = true;
    stopPolling();
    setState(INITIAL);
    setExecutionQuote(null);
  }, [stopPolling]);

  const fail = useCallback((message: string) => {
    setState((s) => ({ ...s, phase: "failed", error: message }));
  }, []);

  const runAction = useCallback(
    async (action: SwapAction, planId: string | null, quoteId: string) => {
      if (cancelled.current || !provider || !walletAddress) return;
      const isCurrent = () => !cancelled.current && context.current.generation === generation;
      const actionQuote = quoteSnapshot.current;
      setState((s) => ({ ...s, currentAction: action, planId, error: null }));

      try {
        switch (action.kind) {
          case "COMPLETE":
            {
              const result = await fetchSwapStatus(action.swapId, walletAddress);
              if (!isCurrent()) return;
              if (result.status !== "COMPLETED") { beginPolling(action.swapId, quoteId, planId); return; }
              setState((s) => ({ ...s, actualAmountOut: result.actualAmountOut,
                sourceHash: result.sourceTransactionHash ?? s.sourceHash,
                destinationHash: result.destinationTransactionHash ?? s.destinationHash }));
            }
            clearPendingSwap(walletAddress, pending.current);
            pending.current = null;
            setState((s) => ({ ...s, phase: "completed", status: "COMPLETED", currentAction: null }));
            return;

          case "SIGN_TYPED_DATA": {
            setState((s) => ({ ...s, phase: "awaiting-wallet", status: action.chainId ? s.status : s.status }));
            if (action.chainId) await switchChain(provider, action.chainId);
            if (!isCurrent()) return;
            const signature = await signTypedData(provider, walletAddress, action.typedData);
            if (!isCurrent()) return;
            if (planId) {
              const next = await advancePlan(planId, {
                quoteId,
                swapId: action.swapId,
                completedStepId: action.id,
                signature,
              }, walletAddress);
              if (!isCurrent()) return;
              await onNext(next.action, next.planId ?? planId, quoteId);
            } else {
              // Permit-first classic flow: re-run execute with the signature.
              const next = await requestExecution({
                quoteId,
                walletAddress: walletAddress as `0x${string}`,
                permitSignature: signature,
              });
              if (!isCurrent()) return;
              await onNext(next.action, next.planId ?? null, quoteId);
            }
            return;
          }

          case "SEND_TRANSACTION": {
            setState((s) => ({ ...s, phase: "awaiting-wallet" }));
            const persisted = readPendingSwap(walletAddress);
            if (persisted?.awaitingBroadcast || persisted?.broadcast) {
              throw new Error("A wallet transaction is already pending. Recover its hash before sending again.");
            }
            const reservation: PendingSwapExecution = { ...pending.current, walletAddress, quoteId, quote: actionQuote,
              swapId: action.swapId, planId, awaitingBroadcast: action, preparing: false };
            await switchChain(provider, action.chainId);
            if (!isCurrent()) return;
            if (!writePendingSwap(reservation)) {
              if (pending.current?.preparing) { clearPendingSwap(walletAddress, pending.current); pending.current = null; }
              throw new Error("Browser storage is unavailable. Enable storage before sending a swap so its transaction can be recovered.");
            }
            pending.current = reservation;
            const hash = await sendTransaction(provider, walletAddress, action.transaction);
            // Even if the wallet changed while its dialog was open, preserve the
            // returned hash under the wallet that initiated the transaction.
            const prior = readPendingSwap(walletAddress) ?? reservation;
            const saved: PendingSwapExecution = { walletAddress, quoteId, quote: actionQuote, swapId: action.swapId,
              planId, sourceHash: prior?.sourceHash ?? (!action.approval && action.chainId === actionQuote?.sourceChainId ? hash : undefined),
              destinationHash: !action.approval && action.chainId === actionQuote?.destinationChainId ? hash : prior?.destinationHash,
              broadcast: { action, hash }, revision: prior?.revision };
            writePendingSwap(saved);
            if (!isCurrent()) return;
            pending.current = saved;

            // An approval transaction precedes the swap and does not consume the
            // quote. Wait for it to mine, then re-run execute to get the swap
            // action. (Plan-based approvals are advanced via advancePlan below.)
            if (action.approval && !planId) {
              setState((s) => ({ ...s, phase: "polling", status: "APPROVAL_SUBMITTED" }));
              await verifyApprovalHash(provider, walletAddress, action, hash);
              if (!isCurrent()) return;
              await waitForReceipt(provider, hash, () => !isCurrent());
              if (!isCurrent()) return;
              setState((s) => ({ ...s, status: "APPROVAL_CONFIRMED" }));
              const next = await requestExecution({
                quoteId,
                walletAddress: walletAddress as `0x${string}`,
              });
              if (!isCurrent()) return;
              clearPendingSwap(walletAddress, pending.current);
              pending.current = null;
              setState((s) => ({ ...s, swapId: next.swapId, status: next.status }));
              await onNext(next.action, next.planId ?? null, quoteId);
              return;
            }

            if (!action.approval && action.chainId === actionQuote?.sourceChainId) {
              setState((s) => ({ ...s, sourceHash: s.sourceHash ?? hash }));
            }
            if (planId) {
              const next = await advancePlan(planId, {
                quoteId,
                swapId: action.swapId,
                completedStepId: action.id,
                transactionHash: hash,
              }, walletAddress);
              if (!isCurrent()) return;
              if (pending.current) { delete pending.current.broadcast; writePendingSwap(pending.current); }
              await onNext(next.action, next.planId ?? planId, quoteId);
            } else {
              const res = await reportSubmission(action.swapId, {
                actionId: action.id,
                chainId: action.chainId,
                transactionHash: hash,
              }, walletAddress);
              if (!isCurrent()) return;
              if (pending.current) { delete pending.current.broadcast; writePendingSwap(pending.current); }
              setState((s) => ({
                ...s,
                status: res.status,
                sourceHash: res.sourceTransactionHash ?? s.sourceHash,
              }));
              beginPolling(action.swapId, quoteId, planId);
            }
            return;
          }

          case "SWITCH_NETWORK":
            await switchChain(provider, action.chainId);
            if (!isCurrent()) return;
            beginPolling(action.swapId, quoteId, planId);
            return;

          case "WAIT_FOR_TRANSACTION":
          case "WAIT_FOR_BRIDGE":
          case "REFRESH_PLAN":
            setState((s) => ({ ...s, phase: "polling" }));
            beginPolling(action.swapId, quoteId, planId);
            return;

          default:
            fail("Unsupported action.");
        }
      } catch (e) {
        if (!isCurrent()) return;
        if (pending.current?.preparing) {
          clearPendingSwap(walletAddress, pending.current);
          pending.current = null;
        }
        if (pending.current?.awaitingBroadcast && isUserRejection(e)) {
          delete pending.current.awaitingBroadcast;
          if (!pending.current.sourceHash && !pending.current.destinationHash) {
            clearPendingSwap(walletAddress, pending.current);
            pending.current = null;
          } else writePendingSwap(pending.current);
        }
        if (e instanceof SwapClientError && e.code === "TRANSACTION_REVERTED") {
          clearPendingSwap(walletAddress, pending.current);
          pending.current = null;
          fail(e.message);
          return;
        }
        if (pending.current && isUserRejection(e)) {
          stopPolling();
          setState((s) => ({ ...s, phase: "polling", error: "Your broadcast is saved. Resume when you are ready for the next wallet action." }));
          return;
        }
        if (pending.current?.broadcast && !pending.current.broadcast.action.approval) {
          setState((s) => ({ ...s, phase: "polling", status: "SOURCE_TRANSACTION_SUBMITTED",
            error: "Your transaction was broadcast. Retrying tracking; do not send the swap again." }));
          beginPolling(pending.current.swapId, quoteId, planId);
          return;
        }
        if (pending.current?.broadcast?.action.approval) {
          setState((s) => ({ ...s, phase: "polling", error: "Waiting to recover the approval transaction." }));
          beginPolling(pending.current.swapId, quoteId, planId);
          return;
        }
        if (pending.current) {
          setState((s) => ({ ...s, phase: "polling", error: "Your transaction is saved. Retrying tracking." }));
          beginPolling(pending.current.swapId, quoteId, planId);
          return;
        }
        if (isUserRejection(e)) {
          fail("You rejected the request in your wallet.");
        } else {
          fail(e instanceof SwapClientError ? e.message : e instanceof Error ? e.message : "Execution failed.");
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, walletAddress]
  );

  // Indirection so the switch cases can call the latest runAction.
  const runRef = useRef(runAction);
  runRef.current = runAction;
  const onNext = useCallback(
    (action: SwapAction, planId: string | null, quoteId: string) =>
      runRef.current(action, planId, quoteId),
    []
  );

  const beginPolling = useCallback(
    (swapId: string, quoteId: string, planId: string | null) => {
      stopPolling();
      const isCurrent = () => !cancelled.current && context.current.generation === generation;
      const tick = async () => {
        if (!isCurrent()) return;
        pollTimer.current = null;
        let keepPolling = true;
        try {
          if (!walletAddress) return;
          await withSwapWalletLock(walletAddress, async () => {
          if (!isCurrent()) { keepPolling = false; return; }
          const snapshot = pendingSwapSnapshot(walletAddress);
          if (snapshot.record && (snapshot.record.swapId !== swapId || snapshot.record.quoteId !== quoteId)) {
            keepPolling = false;
            pending.current = snapshot.record;
            quoteSnapshot.current = snapshot.record.quote;
            setExecutionQuote(snapshot.record.quote);
            setState({ ...INITIAL, phase: "polling", swapId: snapshot.record.swapId, planId: snapshot.record.planId,
              sourceHash: snapshot.record.sourceHash, destinationHash: snapshot.record.destinationHash });
            beginPolling(snapshot.record.swapId, snapshot.record.quoteId, snapshot.record.planId);
            return;
          }
          if (snapshot.available && !snapshot.record && pending.current?.revision !== undefined) {
            keepPolling = false;
            pending.current = null;
            setState(INITIAL);
            return;
          }
          // A failed storage write after broadcast leaves the durable marker at
          // the same revision. Keep the richer in-memory hash for that revision.
          if (snapshot.record && (!pending.current || snapshot.record.revision !== pending.current.revision)) pending.current = snapshot.record;
          const saved = pending.current;
          if (saved?.awaitingBroadcast && !saved.broadcast) {
            keepPolling = false;
            setState((s) => ({ ...s, phase: "polling", error: "The wallet response is unknown. Check wallet activity and recover the transaction hash; do not send again." }));
            return;
          }
          if (saved?.broadcast && walletAddress && provider) {
            const { action, hash } = saved.broadcast;
            if (action.approval && !saved.planId) {
              await switchChain(provider, action.chainId);
              if (!isCurrent()) return;
              await verifyApprovalHash(provider, walletAddress, action, hash);
              if (!isCurrent()) return;
              await waitForReceipt(provider, hash, () => !isCurrent());
              if (!isCurrent()) return;
              const next = await requestExecution({ quoteId, walletAddress: walletAddress as `0x${string}` });
              if (!isCurrent()) return;
              clearPendingSwap(walletAddress, saved);
              pending.current = null;
              await runRef.current(next.action, next.planId ?? null, quoteId);
              keepPolling = false;
              return;
            }
            if (saved.planId) {
              const next = await advancePlan(saved.planId, { quoteId, swapId,
                completedStepId: action.id, transactionHash: hash }, walletAddress);
              if (!isCurrent()) return;
              delete saved.broadcast;
              delete saved.awaitingBroadcast;
              writePendingSwap(saved);
              await runRef.current(next.action, next.planId ?? saved.planId, quoteId);
              keepPolling = false;
              return;
            }
            await reportSubmission(swapId, { actionId: action.id, chainId: action.chainId, transactionHash: hash }, walletAddress);
            if (!isCurrent()) return;
            delete saved.broadcast;
            delete saved.awaitingBroadcast;
            writePendingSwap(saved);
          }
          if (!walletAddress) return;
          const res = await fetchSwapStatus(swapId, walletAddress);
          if (!isCurrent()) return;
          setState((s) => ({
            ...s,
            status: res.status,
            sourceHash: res.sourceTransactionHash ?? s.sourceHash,
            destinationHash: res.destinationTransactionHash ?? s.destinationHash,
            actualAmountOut: res.actualAmountOut ?? s.actualAmountOut,
          }));
          if (TERMINAL.includes(res.status)) {
            keepPolling = false;
            clearPendingSwap(walletAddress, pending.current);
            pending.current = null;
            setState((s) => ({ ...s, phase: res.status === "COMPLETED" ? "completed" : "failed" }));
            stopPolling();
            return;
          }
          // A new actionable step is available — execute it.
          if (res.action && res.action.kind !== "COMPLETE" && !isWaitAction(res.action)) {
            keepPolling = false;
            stopPolling();
            await runRef.current(res.action, planId, quoteId);
            return;
          }
          if (res.action?.kind === "COMPLETE") {
            // A completed plan action still waits for reconciled settlement.
            setState((s) => ({ ...s, phase: "polling" }));
          }
          });
        } catch (e) {
          if (!isCurrent()) return;
          if (e instanceof SwapClientError && (e.code === "TRANSACTION_REVERTED" ||
              (savedApproval(pending.current) && ["QUOTE_EXPIRED", "QUOTE_NOT_FOUND"].includes(e.code)))) {
            if (walletAddress) clearPendingSwap(walletAddress, pending.current);
            pending.current = null;
            fail(e.message);
            stopPolling();
            return;
          }
          setState((s) => ({ ...s, error: e instanceof Error ? e.message : "Tracking is unavailable. Your broadcast is saved; do not send again." }));
        }
        if (keepPolling && isCurrent() && !pollTimer.current) pollTimer.current = setTimeout(tick, 4000);
      };
      pollTimer.current = setTimeout(tick, 2500);
    },
    [stopPolling, provider, walletAddress, fail, generation]
  );

  const start = useCallback(
    async (quoteId: string, quote?: NestSwapQuote) => {
      if (!provider || !walletAddress) {
        fail("Connect a wallet first.");
        return;
      }
      cancelled.current = false;
      try { await withSwapWalletLock(walletAddress, async () => {
      if (context.current.generation !== generation) return;
      const saved = readPendingSwap(walletAddress);
      if (saved?.preparing && !saved.awaitingBroadcast && !saved.broadcast && !saved.sourceHash) {
        clearPendingSwap(walletAddress, saved);
        pending.current = null;
      }
      const existingPending = readPendingSwap(walletAddress) ?? pending.current;
      if (existingPending) {
        const existing = existingPending;
        pending.current = existing;
        quoteSnapshot.current = existing.quote;
        setExecutionQuote(existing.quote);
        setState({ ...INITIAL, phase: "polling", swapId: existing.swapId, planId: existing.planId,
          sourceHash: existing.sourceHash, destinationHash: existing.destinationHash, error: "Resume your pending swap before starting another." });
        beginPolling(existing.swapId, existing.quoteId, existing.planId);
        return;
      }
      quoteSnapshot.current = quote ?? null;
      setExecutionQuote(quote ?? null);
      setState({ ...INITIAL, phase: "running" });
      pending.current = { walletAddress, quoteId, quote: quote ?? null, swapId: quoteId, planId: null, preparing: true };
      writePendingSwap(pending.current);
      try {
        await ensureWalletSession(walletAddress, async (message) => provider.request({
          method: "personal_sign", params: [stringToHex(message), walletAddress],
        } as never) as Promise<string>);
        if (context.current.generation !== generation) return;
        const res = await requestExecution({
          quoteId,
          walletAddress: walletAddress as `0x${string}`,
        });
        if (context.current.generation !== generation) return;
        if (res.planId && pending.current) {
          const activePlan = { ...pending.current, swapId: res.swapId, planId: res.planId, preparing: false };
          if (!writePendingSwap(activePlan)) throw new Error("Could not persist this plan. Enable browser storage before signing.");
          pending.current = activePlan;
        }
        setState((s) => ({ ...s, swapId: res.swapId, planId: res.planId ?? null, status: res.status }));
        await runRef.current(res.action, res.planId ?? null, quoteId);
      } catch (e) {
        if (context.current.generation !== generation) return;
        fail(e instanceof SwapClientError ? e.message : e instanceof Error ? e.message : "Could not start swap.");
      } finally {
        if (context.current.generation === generation && pending.current?.preparing && pending.current.walletAddress === walletAddress) {
          clearPendingSwap(walletAddress, pending.current);
          pending.current = null;
        }
      }
      }); } catch (e) {
        if (context.current.generation !== generation) return;
        const error = e instanceof Error ? e.message : "Another wallet action is already in progress.";
        if (pending.current) setState((s) => ({ ...s, phase: "polling", error }));
        else fail(error);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, walletAddress]
  );

  const resume = useCallback(async () => {
    if (!provider || !walletAddress || !pending.current) return;
    try {
      await withSwapWalletLock(walletAddress, async () => {
      if (context.current.generation !== generation) return;
      await ensureWalletSession(walletAddress, async (message) => provider.request({
        method: "personal_sign", params: [stringToHex(message), walletAddress],
      } as never) as Promise<string>);
      if (context.current.generation !== generation) return;
      const saved = pending.current;
      if (!saved) return;
      cancelled.current = false;
      setState((s) => ({ ...s, phase: "polling", error: null }));
      beginPolling(saved.swapId, saved.quoteId, saved.planId);
      });
    } catch (e) { if (context.current.generation === generation) setState((s) => ({ ...s, error: e instanceof Error ? e.message : "Could not resume tracking." })); }
  }, [provider, walletAddress, beginPolling, generation]);

  const recoverBroadcast = useCallback(async (hash: string) => {
    const expected = pending.current;
    const saved = pendingSwapSnapshot(walletAddress ?? "").record ?? expected;
    if (!walletAddress || !saved?.awaitingBroadcast || !/^0x[\da-f]{64}$/i.test(hash)) {
      setState((s) => ({ ...s, error: "Enter the complete transaction hash from your wallet activity." }));
      return;
    }
    try { await withSwapWalletLock(walletAddress, async () => {
    const current = readPendingSwap(walletAddress) ?? saved;
    if (context.current.generation !== generation || !expected || current.quoteId !== expected.quoteId ||
        current.swapId !== expected.swapId || current.awaitingBroadcast?.id !== expected.awaitingBroadcast?.id) return;
    pending.current = current;
    current.broadcast = { action: current.awaitingBroadcast!, hash: hash as `0x${string}` };
    writePendingSwap(current);
    cancelled.current = false;
    setState((s) => ({ ...s, phase: "polling", error: "Verifying this transaction against the issued swap action." }));
    beginPolling(current.swapId, current.quoteId, current.planId);
    }); } catch (e) { if (context.current.generation === generation) setState((s) => ({ ...s, error: e instanceof Error ? e.message : "Could not recover this wallet action." })); }
  }, [walletAddress, beginPolling, generation]);

  useEffect(() => {
    cancelled.current = true;
    stopPolling();
    pending.current = null;
    quoteSnapshot.current = null;
    setState(INITIAL);
    setExecutionQuote(null);
    if (!walletAddress || !provider) return;
    const saved = readPendingSwap(walletAddress);
    if (!saved) return;
    if (saved.preparing && !saved.awaitingBroadcast && !saved.broadcast && !saved.sourceHash) return;
    pending.current = saved;
    quoteSnapshot.current = saved.quote;
    setExecutionQuote(saved.quote);
    cancelled.current = false;
    setState({ ...INITIAL, phase: "polling", swapId: saved.swapId, planId: saved.planId,
      sourceHash: saved.sourceHash, destinationHash: saved.destinationHash, status: "SOURCE_TRANSACTION_SUBMITTED" });
    beginPolling(saved.swapId, saved.quoteId, saved.planId);
    return () => { cancelled.current = true; stopPolling(); };
  }, [walletAddress, provider, beginPolling, stopPolling]);

  useEffect(() => () => { cancelled.current = true; stopPolling(); }, [stopPolling]);

  return { state, start, reset, resume, recoverBroadcast, needsHash: state.phase === "polling" && !!pending.current?.awaitingBroadcast, quote: executionQuote };
}

function isWaitAction(action: SwapAction): boolean {
  return (
    action.kind === "WAIT_FOR_TRANSACTION" ||
    action.kind === "WAIT_FOR_BRIDGE" ||
    action.kind === "REFRESH_PLAN"
  );
}

function savedApproval(pending: PendingSwapExecution | null): boolean {
  return !!pending?.broadcast?.action.approval && !pending.planId;
}

function isUserRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: number; message?: string };
  if (e.code === 4001) return true;
  return typeof e.message === "string" && /user rejected|denied|rejected the request/i.test(e.message);
}
