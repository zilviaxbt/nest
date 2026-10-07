/**
 * Nest Maps — backend contract types.
 * All data flows through these interfaces; UI never hardcodes graph data.
 */

/** Entity category drives node color and icon in the graph. */
export type NodeCategory =
  | "wallet"
  | "liquidity_pool"
  | "token_contract"
  | "exchange"
  | "bridge"
  | "blacklisted"
  | "unknown";

/** Investigation view mode. */
export type ViewMode = "wallet" | "token";

/** Dev-only data source — remove before production. */
export type MapsDataSource = "mock" | "indexer";

/** Known label taxonomy — backend can extend over time. */
export type LabelType =
  | "uniswap_pool"
  | "robinhood_router"
  | "bridge"
  | "treasury"
  | "burn"
  | "deployer"
  | "marketing"
  | "team"
  | "exchange"
  | "multisig"
  | "lp_locker"
  | "liquidity_pair"
  | "whale"
  | "contract"
  | "sniper"
  | "dormant"
  | "unknown";

export type TimeRange = "24h" | "7d" | "30d" | "90d" | "1y" | "all";

export interface NestLabel {
  address: string;
  labels: LabelType[];
  nickname?: string;
  tags?: string[];
  riskScore?: number | null;
}

export interface TokenHolding {
  tokenAddress: string;
  symbol: string;
  name: string;
  balance: string;
  balanceUsd?: number | null;
  /** Unit price behind balanceUsd, kept when the value is past the position cap so the row still sorts by size. */
  priceUsd?: number | null;
  decimals?: number;
}

export interface TransferRecord {
  id: string;
  hash: string;
  from: string;
  to: string;
  tokenAddress?: string;
  tokenSymbol?: string;
  value: string;
  valueUsd?: number | null;
  timestamp: number;
  direction?: "in" | "out";
}

export interface CounterpartySummary {
  address: string;
  txCount: number;
  totalVolume: string;
  totalVolumeUsd?: number | null;
  inbound: number;
  outbound: number;
  lastSeen: number;
  labels?: LabelType[];
  nickname?: string;
}

export interface NestNode {
  address: string;
  category: NodeCategory;
  label?: LabelType;
  labels?: LabelType[];
  nickname?: string;
  balance?: string;
  balanceUsd?: number | null;
  txCount?: number;
  /** 0–1 share of supply. A raw bubble map sends share of its sampled holders; indexerTokenMap rebases it. */
  holderShare?: number;
  tokenBalance?: string;
  firstSeen?: number;
  lastSeen?: number;
  isCenter?: boolean;
  bundledWith?: string[];
  /** Bundle cluster ids this node belongs to (contract mode). */
  bundleIds?: string[];
  /** Layout hint — populated client-side after fetch. */
  level?: number;
}

/** Launch / funding cluster detected in contract (token) mode. */
export type BundleReason = "early_buy" | "shared_funding" | "both";

export interface BundleCluster {
  id: string;
  reason: BundleReason;
  members: string[];
  sharedFunder?: string;
  /** Unix ms — earliest first-buy among members. */
  windowStart?: number;
  /** Unix ms — latest first-buy among members. */
  windowEnd?: number;
  label?: string;
}

export interface NestEdge {
  id: string;
  source: string;
  target: string;
  value: string;
  valueUsd?: number | null;
  tokenAddress?: string;
  tokenSymbol?: string;
  txCount?: number;
  timestamp?: number;
  direction?: "in" | "out" | "swap";
}

export interface NestGraph {
  nodes: NestNode[];
  edges: NestEdge[];
  centerAddress: string;
  viewMode: ViewMode;
  generatedAt: number;
  truncated?: boolean;
}

export interface WalletMapResponse {
  wallet: WalletDetails;
  graph: NestGraph;
}

export interface TokenMapResponse {
  token: TokenDetails;
  graph: NestGraph;
}

export interface WalletDetails {
  address: string;
  ens?: string | null;
  nickname?: string;
  labels: LabelType[];
  tags: string[];
  balance: string;
  balanceUsd?: number | null;
  netWorthUsd?: number | null;
  tokensHeld: TokenHolding[];
  recentTransfers: TransferRecord[];
  counterparties: CounterpartySummary[];
  txCount: number;
  firstSeen: number;
  lastSeen: number;
  riskScore?: number | null;
}

export interface TokenDetails {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  totalSupply: string;
  holderCount: number;
  labels: LabelType[];
  deployer?: string;
  pairAddress?: string;
  lpAddress?: string;
  burnAddress?: string;
  treasuryAddress?: string;
  topHolders: HolderRecord[];
  liquidityUsd?: number | null;
  recentTransfers: TransferRecord[];
  /** Detected funding / early-buy clusters for contract investigation. */
  bundles?: BundleCluster[];
}

export interface HolderRecord {
  address: string;
  balance: string;
  share: number;
  labels?: LabelType[];
  nickname?: string;
  lastActive?: number;
}

export interface NodeDetailsResponse {
  node: NestNode;
  wallet?: WalletDetails;
  token?: TokenDetails;
}

export interface LabelsResponse {
  labels: NestLabel[];
}

export interface TransfersResponse {
  transfers: TransferRecord[];
  total: number;
  page: number;
  pageSize: number;
}

export interface HoldersResponse {
  holders: HolderRecord[];
  total: number;
}

export interface GraphExpandRequest {
  address: string;
  viewMode: ViewMode;
  /** The graph route expands one hop only. */
  depth?: 1;
  timeRange?: TimeRange;
  source?: MapsDataSource;
}

export interface SearchSuggestion {
  type: "wallet" | "token" | "label";
  address?: string;
  symbol?: string;
  label?: LabelType;
  display: string;
  subtitle?: string;
}

export interface SearchResponse {
  suggestions: SearchSuggestion[];
}

/** Client-side filter state — some fields are future placeholders. */
export interface MapFilters {
  minBalance: number | null;
  maxBalance: number | null;
  minTransferValue: number | null;
  dateFrom: number | null;
  dateTo: number | null;
  token: string | null;
  walletType: NodeCategory | null;
  label: LabelType | null;
  excludeContracts: boolean;
  excludeLps: boolean;
  hideSmallHolders: boolean;
  directNeighborsOnly: boolean;
}

export interface MapSettings {
  timeRange: TimeRange;
  /** Node/cluster name labels under bubbles. */
  showLabels: boolean;
  /** Token symbol labels on transfer edges. */
  showTransferLabels: boolean;
  animateEdges: boolean;
  clusterUnknown: boolean;
}

export type InspectorTab =
  | "overview"
  | "portfolio"
  | "transfers"
  | "counterparties"
  | "labels"
  | "activity"
  | "supply"
  | "holders"
  | "distribution"
  | "bundling"
  | "liquidity"
  | "deployer"
  | "pair";
