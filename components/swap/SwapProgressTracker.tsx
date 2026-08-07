"use client";

import type { ExecutionState } from "@/lib/swap/hooks/useSwapExecution";
import type { NestSwapQuote } from "@/lib/swap/types";
import { formatTokenAmount } from "@/lib/swap/format";
import { FeatherDropAnimation } from "@/components/swap/FeatherDropAnimation";
import { EXPLORER_BASE } from "@/lib/explorer/links";

const explorerBase = EXPLORER_BASE;

function txLink(hash?: string): string | null {
  if (!hash) return null;
  return `${explorerBase}/tx/${hash}`;
}

/** Live progress + terminal success/failure view for an in-flight swap. */
export function SwapProgressTracker({
  state,
  quote,
  onReset,
}: {
  state: ExecutionState;
  quote: NestSwapQuote | null;
  onReset: () => void;
}) {
  const isDone = state.phase === "completed";
  const isFailed = state.phase === "failed";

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
          <span className="h-3 w-3 motion-safe:animate-spin rounded-full border-2 border-primary border-t-transparent" />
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

      {isDone && quote ? (
        <p className="text-[11px] text-foreground">
          Received{" "}
          {formatTokenAmount(
            state.actualAmountOut ?? quote.amountOut,
            quote.tokenOut.decimals
          )}{" "}
          {quote.tokenOut.symbol}
        </p>
      ) : null}

      {isFailed && state.error ? (
        <p className="text-[11px] text-destructive">{state.error}</p>
      ) : null}

      <div className="flex flex-col gap-1 text-[11px]">
        {txLink(state.sourceHash) ? (
          <a
            href={txLink(state.sourceHash)!}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            View source transaction ↗
          </a>
        ) : null}
        {txLink(state.destinationHash) && state.destinationHash !== state.sourceHash ? (
          <a
            href={txLink(state.destinationHash)!}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline"
          >
            View destination transaction ↗
          </a>
        ) : null}
      </div>

      {(isDone || isFailed) && (
        <button
          type="button"
          onClick={onReset}
          className="w-full rounded-md bg-muted py-3 font-mono text-[12px] font-bold uppercase tracking-widest text-foreground transition-colors hover:bg-accent"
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
