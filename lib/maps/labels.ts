import type { EntityType } from "@/lib/explorer/types";
import type { LabelType } from "./types";

const entityLabels: Partial<Record<EntityType, LabelType[]>> = {
  TOKEN: ["contract"], CONTRACT: ["contract"], PROXY: ["contract"], IMPLEMENTATION: ["contract"], PROTOCOL: ["contract"],
  LIQUIDITY_POOL: ["liquidity_pair"], ROUTER: ["robinhood_router"], FACTORY: ["robinhood_router"],
  EXCHANGE: ["exchange"], BRIDGE: ["bridge"], BURN: ["burn"], DEPLOYER: ["deployer"],
  TREASURY: ["treasury"], MULTISIG: ["multisig"],
};

/** Keep canonical entity classification separate from a human display name. */
export function graphLabelTypes(type: EntityType, displayLabel?: string): LabelType[] {
  const out = new Set<LabelType>(entityLabels[type] ?? []);
  const text = displayLabel?.toLowerCase() ?? "";
  if (/uniswap.*pool|uniswap.*pair/.test(text)) out.add("uniswap_pool");
  if (/\blp.*locker\b/.test(text)) out.add("lp_locker");
  if (/\bpool\b|\bpair\b/.test(text)) out.add("liquidity_pair");
  if (/\brouter\b|\bfactory\b/.test(text)) out.add("robinhood_router");
  for (const label of ["treasury", "burn", "deployer", "team", "marketing", "whale", "sniper", "dormant", "bridge", "exchange", "multisig", "contract"] as const) {
    if (new RegExp(`\\b${label}\\b`).test(text)) out.add(label);
  }
  return [...out];
}
