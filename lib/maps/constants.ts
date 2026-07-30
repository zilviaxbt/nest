import type { LabelType, NodeCategory, TimeRange } from "./types";

/** Node category → graph color (Tailwind-compatible hex). */
export const NODE_COLORS: Record<NodeCategory, string> = {
  wallet: "#60a5fa",
  liquidity_pool: "#34d399",
  token_contract: "#22d3ee",
  exchange: "#fb923c",
  bridge: "#fbbf24",
  blacklisted: "#f87171",
  unknown: "#94a3b8",
};

export const NODE_GLOW: Record<NodeCategory, string> = {
  wallet: "rgba(96, 165, 250, 0.4)",
  liquidity_pool: "rgba(52, 211, 153, 0.4)",
  token_contract: "rgba(34, 211, 238, 0.45)",
  exchange: "rgba(251, 146, 60, 0.45)",
  bridge: "rgba(251, 191, 36, 0.4)",
  blacklisted: "rgba(248, 113, 113, 0.4)",
  unknown: "rgba(148, 163, 184, 0.3)",
};

export const HIGHLIGHT_CYAN = "#22d3ee";

export const LABEL_DISPLAY: Record<LabelType, string> = {
  uniswap_pool: "Uniswap Pool",
  robinhood_router: "Robinhood Router",
  bridge: "Bridge",
  treasury: "Treasury",
  burn: "Burn",
  deployer: "Deployer",
  marketing: "Marketing",
  team: "Team",
  exchange: "Exchange",
  multisig: "Multisig",
  lp_locker: "LP Locker",
  liquidity_pair: "Liquidity Pair",
  whale: "Whale",
  contract: "Contract",
  sniper: "Sniper",
  dormant: "Dormant",
  unknown: "Unknown",
};

export const CATEGORY_FROM_LABEL: Partial<Record<LabelType, NodeCategory>> = {
  uniswap_pool: "liquidity_pool",
  liquidity_pair: "liquidity_pool",
  lp_locker: "liquidity_pool",
  robinhood_router: "exchange",
  exchange: "exchange",
  bridge: "bridge",
  contract: "token_contract",
  deployer: "wallet",
  treasury: "wallet",
  team: "wallet",
  marketing: "wallet",
  burn: "wallet",
  whale: "wallet",
  sniper: "wallet",
  dormant: "wallet",
  multisig: "wallet",
};

export const TIME_RANGE_OPTIONS: { value: TimeRange; label: string }[] = [
  { value: "24h", label: "24H" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "90d", label: "90D" },
  { value: "1y", label: "1Y" },
  { value: "all", label: "All" },
];

export const DEFAULT_FILTERS = {
  minBalance: null,
  maxBalance: null,
  minTransferValue: null,
  dateFrom: null,
  dateTo: null,
  token: null,
  walletType: null,
  label: null,
  excludeContracts: false,
  excludeLps: false,
  hideSmallHolders: false,
  directNeighborsOnly: false,
} as const;

export const DEFAULT_SETTINGS = {
  timeRange: "30d" as TimeRange,
  showLabels: true,
  showTransferLabels: true,
  animateEdges: true,
  clusterUnknown: true,
} as const;

export const EXPLORER_BASE =
  process.env.NEXT_PUBLIC_EXPLORER_URL ?? "https://explorer.robinhood.com/address";
