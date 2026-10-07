"use client";

import { useEffect, useRef, useState } from "react";
import type { ExecutionState } from "@/lib/swap/hooks/useSwapExecution";
import type { NestSwapQuote } from "@/lib/swap/types";
import { formatTokenAmount } from "@/lib/swap/format";
import { addReceipt, receiptFromExecution } from "@/lib/receipts";
import { FeatherDropAnimation } from "@/components/swap/FeatherDropAnimation";
import { explorerTxUrl } from "@/lib/explorer/links";

function txLink(hash?: string): string | null {
  if (!hash) return null;
  return explorerTxUrl(hash);
}

/**
 * Live progress + terminal success/failure view for an in-flight swap.
 *
 * On settle (completed OR failed) it writes the permanent receipt to the
 * Activity store (lib/receipts — "nest-receipts-v1") exactly once per
 * execution. The Feather on success is the system's ONLY celebration
 * (docs/AURORA.md → Motion table); it fires once and is absent under
 * reduced motion.
 */
export function SwapProgressTracker({
  state,
  quote,
  onReset,
  onResume,
  needsHash,
  onRecoverHash,
}: {
  state: ExecutionState;
  quote: NestSwapQuote | null;
  onReset: () => void;
  onResume?: () => void;
  needsHash?: boolean;
  onRecoverHash?: (hash: string) => void;
}) {
  const [recoveryHash, setRecoveryHash] = useState("");
  const isDone = state.phase === "completed";
  const isFailed = state.phase === "failed";
  const settled = isDone || isFailed;

  // One receipt per execution: the tracker mounts fresh for each run and this
  // ref guards the settle transition against later state churn.
  const wroteReceipt = useRef(false);
  useEffect(() => {
    if (!settled || wroteReceipt.current) return;
    const receipt = receiptFromExecution(state, quote);
    if (!receipt) return;
    wroteReceipt.current = true;
    addReceipt(receipt);
  }, [settled, state, quote]);

  const label = isDone
    ? "Swap complete"
    : isFailed
      ? "Swap failed"
      : state.currentAction?.label ?? humanStatus(state.status);

  return (
    <div className="relative space-y-3 overflow-hidden rounded-md border border-border bg-muted/40 p-4">
      {isDone ? <FeatherDropAnimation /> : null}
      <div className="flex items-center gap-2">
        {!isDone && !isFailed ? (
          <span className="h-3.5 w-3.5 motion-safe:animate-spin rounded-full border-[1.5px] border-primary border-t-transparent" />
        ) : (
          <span
            className={`flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold ${
              isDone ? "bg-success/20 text-success" : "bg-destructive/20 text-destructive"
            }`}
          >
            {isDone ? "✓" : "✕"}
          </span>
        )}
        <span className="text-sm font-medium text-foreground">{label}</span>
      </div>

      {state.status ? (
        <p className="text-[11px] text-muted-foreground">{humanStatus(state.status)}</p>
      ) : null}

      {isDone && quote && state.actualAmountOut !== undefined ? (
        <p className="text-[11px] text-foreground">
          Received{" "}
          <span className="num">
            {formatTokenAmount(
              state.actualAmountOut,
              quote.tokenOut.decimals
            )}{" "}
            {quote.tokenOut.symbol}
          </span>
        </p>
      ) : null}
      {isDone && state.actualAmountOut === undefined ? <p className="text-[11px] text-muted-foreground">Transaction confirmed. Received amount is unavailable.</p> : null}

      {state.error ? (
        <p className="font-mono text-[11px] text-destructive">{state.error}</p>
      ) : null}
      {!settled && state.error && onResume ? <button type="button" onClick={onResume} className="text-sm text-primary">Resume tracking</button> : null}
      {!settled && needsHash && onRecoverHash ? (
        <form onSubmit={(event) => { event.preventDefault(); onRecoverHash(recoveryHash.trim()); }} className="space-y-2">
          <label className="block text-[11px] text-muted-foreground" htmlFor="swap-recovery-hash">Transaction hash from wallet activity</label>
          <input id="swap-recovery-hash" value={recoveryHash} onChange={(event) => setRecoveryHash(event.target.value)}
            placeholder="0x…" autoComplete="off" spellCheck={false} className="h-9 w-full rounded border border-border bg-background px-2 font-mono text-[11px] text-foreground" />
          <button type="submit" className="text-sm text-primary">Verify and resume</button>
        </form>
      ) : null}

      <div className="flex flex-col gap-1 text-[11px]">
        {txLink(state.sourceHash) ? (
          <a
            href={txLink(state.sourceHash)!}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            View source transaction ↗
          </a>
        ) : null}
        {txLink(state.destinationHash) && state.destinationHash !== state.sourceHash ? (
          <a
            href={txLink(state.destinationHash)!}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            View destination transaction ↗
          </a>
        ) : null}
      </div>

      {(isDone || isFailed) && (
        <button
          type="button"
          onClick={onReset}
          className="flex h-9 w-full items-center justify-center rounded border border-border bg-secondary/50 px-4 text-[13px] font-semibold text-foreground transition-colors duration-150 hover:bg-secondary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {isDone ? "New swap" : "Try again"}
        </button>
      )}
    </div>
  );
}

function humanStatus(status: ExecutionState["status"]): string {
  switch (status) {
    case "AWAITING_PERMIT_SIGNATURE":
      return "Waiting for token permit signature…";
    case "AWAITING_SWAP_SIGNATURE":
      return "Confirm the swap in your wallet…";
    case "AWAITING_ORDER_SIGNATURE":
      return "Sign the order in your wallet…";
    case "SOURCE_TRANSACTION_SUBMITTED":
    case "SOURCE_TRANSACTION_PENDING":
      return "Source transaction pending…";
    case "SOURCE_TRANSACTION_CONFIRMED":
      return "Source confirmed. Continuing…";
    case "BRIDGE_PENDING":
      return "Bridging to the destination chain…";
    case "DESTINATION_EXECUTION_PENDING":
      return "Executing on the destination chain…";
    case "COMPLETED":
      return "Delivered.";
    case "FAILED":
      return "The swap did not complete.";
    default:
      return status ? status.replaceAll("_", " ").toLowerCase() : "";
  }
}
