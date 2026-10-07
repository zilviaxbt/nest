"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { EIP1193Provider } from "viem";
import type { SwapAction, TypedDataPayload, WalletTransactionRequest } from "../actions";
import type { NestSwapStatus } from "../types";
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
  const params: Record<string, string> = { from, to: tx.to };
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
        throw new Error("The approval transaction failed on-chain.");
      }
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error("Timed out waiting for the approval to confirm.");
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

/** Shown when the connected wallet changes while a swap is executing. */
export const WALLET_CHANGED_MESSAGE =
  "Your wallet changed during the swap, so nothing more was sent. Start again with the connected wallet.";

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
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelled = useRef(false);
  // The wallet (lower case) the running execution belongs to. Its quote, fee
  // tier, permit and recipient were all built for that wallet, so after an
  // account switch the newly connected wallet must never be asked to sign or
  // send any of it: an ETH-in swap sent from it would spend its ETH and pay
  // the output to the wallet that started the swap.
  const execWallet = useRef<string | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) clearTimeout(pollTimer.current);
    pollTimer.current = null;
  }, []);

  const reset = useCallback(() => {
    cancelled.current = true;
    stopPolling();
    setState(INITIAL);
  }, [stopPolling]);

  const fail = useCallback((message: string) => {
    setState((s) => ({ ...s, phase: "failed", error: message }));
  }, []);

  const runAction = useCallback(
    async (action: SwapAction, planId: string | null, quoteId: string) => {
      if (cancelled.current || !provider || !walletAddress) return;
      setState((s) => ({ ...s, currentAction: action, planId, error: null }));

      // Checked right before every wallet request: stops the execution, with
      // nothing sent, when the connected wallet is not the one that started it.
      const walletChanged = (): boolean => {
        if (execWallet.current === walletAddress.toLowerCase()) return false;
        cancelled.current = true;
        stopPolling();
        fail(WALLET_CHANGED_MESSAGE);
        return true;
      };

      try {
        switch (action.kind) {
          case "COMPLETE":
            setState((s) => ({ ...s, phase: "completed", status: "COMPLETED", currentAction: null }));
            return;

          case "SIGN_TYPED_DATA": {
            if (walletChanged()) return;
            setState((s) => ({ ...s, phase: "awaiting-wallet", status: action.chainId ? s.status : s.status }));
            if (action.chainId) await switchChain(provider, action.chainId);
            const signature = await signTypedData(provider, walletAddress, action.typedData);
            if (planId) {
              const next = await advancePlan(planId, {
                quoteId,
                swapId: action.swapId,
                signature,
              });
              await onNext(next.action, next.planId ?? planId, quoteId);
            } else {
              // Permit-first classic flow: re-run execute with the signature.
              const next = await requestExecution({
                quoteId,
                walletAddress: walletAddress as `0x${string}`,
                permitSignature: signature,
              });
              await onNext(next.action, next.planId ?? null, quoteId);
            }
            return;
          }

          case "SEND_TRANSACTION": {
            if (walletChanged()) return;
            setState((s) => ({ ...s, phase: "awaiting-wallet" }));
            await switchChain(provider, action.chainId);
            const hash = await sendTransaction(provider, walletAddress, action.transaction);

            // An approval transaction precedes the swap and does not consume the
            // quote. Wait for it to mine, then re-run execute to get the swap
            // action. (Plan-based approvals are advanced via advancePlan below.)
            if (action.approval && !planId) {
              setState((s) => ({ ...s, phase: "polling", status: "APPROVAL_SUBMITTED" }));
              await waitForReceipt(provider, hash, () => cancelled.current);
              if (cancelled.current) return;
              setState((s) => ({ ...s, status: "APPROVAL_CONFIRMED" }));
              const next = await requestExecution({
                quoteId,
                walletAddress: walletAddress as `0x${string}`,
              });
              setState((s) => ({ ...s, swapId: next.swapId, status: next.status }));
              await onNext(next.action, next.planId ?? null, quoteId);
              return;
            }

            setState((s) => ({ ...s, sourceHash: s.sourceHash ?? hash }));
            if (planId) {
              const next = await advancePlan(planId, {
                quoteId,
                swapId: action.swapId,
                transactionHash: hash,
              });
              await onNext(next.action, next.planId ?? planId, quoteId);
            } else {
              const res = await reportSubmission(action.swapId, {
                actionId: action.id,
                chainId: action.chainId,
                transactionHash: hash,
              });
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
      const tick = async () => {
        if (cancelled.current) return;
        try {
          const res = await fetchSwapStatus(swapId);
          setState((s) => ({
            ...s,
            status: res.status,
            sourceHash: res.sourceTransactionHash ?? s.sourceHash,
            destinationHash: res.destinationTransactionHash ?? s.destinationHash,
            actualAmountOut: res.actualAmountOut ?? s.actualAmountOut,
          }));
          if (TERMINAL.includes(res.status)) {
            setState((s) => ({ ...s, phase: res.status === "COMPLETED" ? "completed" : "failed" }));
            stopPolling();
            return;
          }
          // A new actionable step is available — execute it.
          if (res.action && res.action.kind !== "COMPLETE" && !isWaitAction(res.action)) {
            stopPolling();
            await runRef.current(res.action, planId, quoteId);
            return;
          }
          if (res.action?.kind === "COMPLETE") {
            setState((s) => ({ ...s, phase: "completed", status: "COMPLETED" }));
            stopPolling();
            return;
          }
        } catch {
          /* transient; keep polling */
        }
        pollTimer.current = setTimeout(tick, 4000);
      };
      pollTimer.current = setTimeout(tick, 2500);
    },
    [stopPolling]
  );

  const start = useCallback(
    async (quoteId: string) => {
      if (!provider || !walletAddress) {
        fail("Connect a wallet first.");
        return;
      }
      cancelled.current = false;
      execWallet.current = walletAddress.toLowerCase();
      setState({ ...INITIAL, phase: "running" });
      try {
        const res = await requestExecution({
          quoteId,
          walletAddress: walletAddress as `0x${string}`,
        });
        setState((s) => ({ ...s, swapId: res.swapId, planId: res.planId ?? null, status: res.status }));
        await runRef.current(res.action, res.planId ?? null, quoteId);
      } catch (e) {
        fail(e instanceof SwapClientError ? e.message : e instanceof Error ? e.message : "Could not start swap.");
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, walletAddress]
  );

  useEffect(() => () => stopPolling(), [stopPolling]);

  return { state, start, reset };
}

function isWaitAction(action: SwapAction): boolean {
  return (
    action.kind === "WAIT_FOR_TRANSACTION" ||
    action.kind === "WAIT_FOR_BRIDGE" ||
    action.kind === "REFRESH_PLAN"
  );
}

function isUserRejection(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: number; message?: string };
  if (e.code === 4001) return true;
  return typeof e.message === "string" && /user rejected|denied|rejected the request/i.test(e.message);
}
