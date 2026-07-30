import type { NestSwapStatus } from "@/lib/swap/types";

export type { NestSwapStatus };

/**
 * Terminal states — no transitions out.
 */
export const TERMINAL_STATUSES: ReadonlySet<NestSwapStatus> = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "QUOTE_EXPIRED",
]);

/**
 * Explicit allowed transitions. Not every route uses every state; this table
 * prevents impossible state changes rather than enumerating one linear path.
 */
const TRANSITIONS: Record<NestSwapStatus, readonly NestSwapStatus[]> = {
  QUOTE_READY: [
    "QUOTE_EXPIRED",
    "AWAITING_NETWORK_SWITCH",
    "AWAITING_APPROVAL_SIGNATURE",
    "AWAITING_PERMIT_SIGNATURE",
    "AWAITING_SWAP_SIGNATURE",
    "AWAITING_ORDER_SIGNATURE",
    "SOURCE_TRANSACTION_SUBMITTED",
    "CANCELLED",
    "FAILED",
  ],
  QUOTE_EXPIRED: [],
  AWAITING_NETWORK_SWITCH: [
    "AWAITING_APPROVAL_SIGNATURE",
    "AWAITING_PERMIT_SIGNATURE",
    "AWAITING_SWAP_SIGNATURE",
    "AWAITING_ORDER_SIGNATURE",
    "SOURCE_TRANSACTION_SUBMITTED",
    "CANCELLED",
    "FAILED",
  ],
  AWAITING_APPROVAL_SIGNATURE: ["APPROVAL_SUBMITTED", "CANCELLED", "FAILED"],
  APPROVAL_SUBMITTED: ["APPROVAL_PENDING", "APPROVAL_CONFIRMED", "FAILED"],
  APPROVAL_PENDING: ["APPROVAL_CONFIRMED", "FAILED"],
  APPROVAL_CONFIRMED: [
    "AWAITING_PERMIT_SIGNATURE",
    "AWAITING_SWAP_SIGNATURE",
    "AWAITING_ORDER_SIGNATURE",
    "SOURCE_TRANSACTION_SUBMITTED",
    "FAILED",
  ],
  AWAITING_PERMIT_SIGNATURE: [
    "AWAITING_SWAP_SIGNATURE",
    "AWAITING_ORDER_SIGNATURE",
    "SOURCE_TRANSACTION_SUBMITTED",
    "CANCELLED",
    "FAILED",
  ],
  AWAITING_SWAP_SIGNATURE: ["SOURCE_TRANSACTION_SUBMITTED", "CANCELLED", "FAILED"],
  AWAITING_ORDER_SIGNATURE: ["ORDER_SUBMITTED", "CANCELLED", "FAILED"],
  ORDER_SUBMITTED: [
    "SOURCE_TRANSACTION_CONFIRMED",
    "DESTINATION_TRANSACTION_CONFIRMED",
    "COMPLETED",
    "FAILED",
  ],
  // Same-chain classic swaps settle in one hop — reconciliation may jump
  // straight to COMPLETED once the source receipt (or provider status) confirms.
  SOURCE_TRANSACTION_SUBMITTED: [
    "SOURCE_TRANSACTION_PENDING",
    "SOURCE_TRANSACTION_CONFIRMED",
    "COMPLETED",
    "FAILED",
  ],
  SOURCE_TRANSACTION_PENDING: ["SOURCE_TRANSACTION_CONFIRMED", "COMPLETED", "FAILED"],
  SOURCE_TRANSACTION_CONFIRMED: [
    "BRIDGE_PENDING",
    "DESTINATION_EXECUTION_PENDING",
    "AWAITING_APPROVAL_SIGNATURE",
    "AWAITING_SWAP_SIGNATURE",
    "AWAITING_NETWORK_SWITCH",
    "COMPLETED",
    "FAILED",
  ],
  BRIDGE_PENDING: ["DESTINATION_EXECUTION_PENDING", "DESTINATION_TRANSACTION_CONFIRMED", "AWAITING_SWAP_SIGNATURE", "AWAITING_NETWORK_SWITCH", "FAILED"],
  DESTINATION_EXECUTION_PENDING: ["DESTINATION_TRANSACTION_CONFIRMED", "COMPLETED", "FAILED"],
  DESTINATION_TRANSACTION_CONFIRMED: ["COMPLETED", "FAILED"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export function isTerminal(status: NestSwapStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function canTransition(from: NestSwapStatus, to: NestSwapStatus): boolean {
  if (from === to) return true;
  return (TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Assert a transition is valid, throwing if not. Used by services to guard the
 * durable swap record against impossible state changes.
 */
export function assertTransition(from: NestSwapStatus, to: NestSwapStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal swap status transition: ${from} -> ${to}`);
  }
}
