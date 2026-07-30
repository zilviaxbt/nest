import type { ExecutionKind, RouteKind } from "@/lib/swap/types";

export type { ExecutionKind, RouteKind };

/**
 * Raw Uniswap Trading API `routing` values we handle. Kept as a domain enum so
 * provider drift is isolated to the adapter.
 */
export type ProviderRouting =
  | "CLASSIC"
  | "WRAP"
  | "UNWRAP"
  | "BRIDGE"
  | "DUTCH_V2"
  | "DUTCH_V3"
  | "PRIORITY"
  | "CHAINED";

export const UNISWAPX_ROUTINGS: readonly ProviderRouting[] = [
  "DUTCH_V2",
  "DUTCH_V3",
  "PRIORITY",
];

/** Route categories that proceed through the single-transaction swap flow. */
export const SINGLE_TX_ROUTINGS: readonly ProviderRouting[] = [
  "CLASSIC",
  "WRAP",
  "UNWRAP",
  "BRIDGE",
];

export function isUniswapXRouting(routing: string): boolean {
  return (UNISWAPX_ROUTINGS as readonly string[]).includes(routing);
}

export function isChainedRouting(routing: string): boolean {
  return routing === "CHAINED";
}

/** Map a provider routing value to the Nest execution family. */
export function executionKindFromRouting(routing: string): ExecutionKind {
  if (isChainedRouting(routing)) return "CHAINED";
  if (isUniswapXRouting(routing)) return "UNISWAPX";
  return "CLASSIC";
}

/**
 * Derive the user-facing RouteKind from the trade shape + provider routing.
 * Cross-chain always wins; wrap/unwrap are same-chain special cases.
 */
export function routeKindFrom(params: {
  routing: string;
  sourceChainId: number;
  destinationChainId: number;
}): RouteKind {
  if (params.sourceChainId !== params.destinationChainId) return "CROSS_CHAIN";
  if (params.routing === "WRAP") return "WRAP";
  if (params.routing === "UNWRAP") return "UNWRAP";
  return "SAME_CHAIN";
}
