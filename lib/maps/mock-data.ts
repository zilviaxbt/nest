/**
 * Realistic mock data for Nest Maps API routes.
 * Replace with backend/indexer calls when endpoints are live.
 */

import type {
  CounterpartySummary,
  HolderRecord,
  LabelType,
  NestEdge,
  NestGraph,
  NestLabel,
  NestNode,
  NodeCategory,
  SearchSuggestion,
  TokenDetails,
  TokenHolding,
  TransferRecord,
  ViewMode,
  WalletDetails,
} from "./types";
import { CATEGORY_FROM_LABEL } from "./constants";

export const MOCK = {
  walletA: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0",
  walletB: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
  walletC: "0x147B8eb97fD247D1545172fc545b7738EB16A398",
  walletD: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  walletE: "0xfB6916855fe6E9dd50dE688F97E2dF71d2631425",
  lp: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
  tokenX: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  tokenY: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  deployer: "0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B",
  treasury: "0x47ac0Fb4F2D84898e4D9e7f4A4e2A2e2e2e2e2e",
  burn: "0x000000000000000000000000000000000000dEaD",
  bridge: "0x3f5CE5FBFe3E9adaf077064D5A373a0d3566D375",
  exchange: "0x28C6c06298d514Db089934071355E5743bf21d60",
  router: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
} as const;

const NOW = Date.now();
const DAY = 86_400_000;

function categoryFor(labels: LabelType[]): NodeCategory {
  for (const l of labels) {
    const cat = CATEGORY_FROM_LABEL[l];
    if (cat) return cat;
  }
  return "wallet";
}

function makeTransfer(
  id: string,
  from: string,
  to: string,
  value: string,
  tokenSymbol: string,
  daysAgo: number,
): TransferRecord {
  return {
    id,
    hash: `0x${id.padStart(64, "a")}`,
    from,
    to,
    tokenSymbol,
    value,
    valueUsd: parseFloat(value) * 0.000001,
    timestamp: NOW - daysAgo * DAY,
  };
}

function makeNode(
  address: string,
  labels: LabelType[],
  opts: Partial<NestNode> = {},
): NestNode {
  return {
    address,
    category: opts.category ?? categoryFor(labels),
    labels,
    label: labels[0],
    nickname: opts.nickname,
    balance: opts.balance,
    balanceUsd: opts.balanceUsd,
    txCount: opts.txCount,
    holderShare: opts.holderShare,
    firstSeen: opts.firstSeen ?? NOW - 180 * DAY,
    lastSeen: opts.lastSeen ?? NOW - Math.floor(Math.random() * 14) * DAY,
    level: opts.level,
    bundledWith: opts.bundledWith,
    isCenter: opts.isCenter,
  };
}

function walletCounterparties(_center: string): CounterpartySummary[] {
  const peers = [
    { address: MOCK.lp, txCount: 42, labels: ["liquidity_pair" as LabelType], nickname: "RH/USDC LP" },
    { address: MOCK.walletB, txCount: 28, labels: ["whale" as LabelType] },
    { address: MOCK.walletC, txCount: 19, labels: [] as LabelType[] },
    { address: MOCK.exchange, txCount: 15, labels: ["exchange" as LabelType], nickname: "Robinhood Hot Wallet" },
    { address: MOCK.bridge, txCount: 8, labels: ["bridge" as LabelType] },
    { address: MOCK.tokenX, txCount: 12, labels: ["contract" as LabelType], nickname: "USDC" },
  ];
  return peers.map((p, i) => ({
    ...p,
    totalVolume: String((p.txCount * 1.2e18).toFixed(0)),
    totalVolumeUsd: p.txCount * 4200,
    inbound: Math.ceil(p.txCount / 2),
    outbound: Math.floor(p.txCount / 2),
    lastSeen: NOW - i * 2 * DAY,
  }));
}

export function mockWalletDetails(address: string): WalletDetails {
  const normalized = address.toLowerCase();
  const isKnown = normalized === MOCK.walletA.toLowerCase();

  return {
    address,
    ens: null,
    nickname: isKnown ? "Primary Trader" : undefined,
    labels: isKnown ? ["whale"] : [],
    tags: isKnown ? ["active", "defi"] : [],
    balance: isKnown ? "1245000000000000000000" : "5000000000000000000",
    balanceUsd: isKnown ? 1_245_000 : 5_200,
    netWorthUsd: isKnown ? 2_890_000 : null,
    txCount: isKnown ? 847 : 23,
    firstSeen: NOW - 420 * DAY,
    lastSeen: NOW - DAY,
    riskScore: null,
    tokensHeld: mockTokenHoldings(),
    recentTransfers: mockTransfersForWallet(address),
    counterparties: walletCounterparties(address),
  };
}

function mockTokenHoldings(): TokenHolding[] {
  return [
    {
      tokenAddress: MOCK.tokenX,
      symbol: "USDC",
      name: "USD Coin",
      balance: "450000000000",
      balanceUsd: 450_000,
      decimals: 6,
    },
    {
      tokenAddress: MOCK.tokenY,
      symbol: "USDT",
      name: "Tether USD",
      balance: "280000000000",
      balanceUsd: 280_000,
      decimals: 6,
    },
    {
      tokenAddress: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
      symbol: "RH",
      name: "Robinhood Token",
      balance: "12500000000000000000000",
      balanceUsd: 890_000,
      decimals: 18,
    },
  ];
}

function mockTransfersForWallet(center: string): TransferRecord[] {
  return [
    makeTransfer("t1", MOCK.lp, center, "5000000000000000000", "RH", 1),
    makeTransfer("t2", center, MOCK.walletB, "1200000000000000000000", "RH", 2),
    makeTransfer("t3", center, MOCK.walletC, "800000000000000000000", "RH", 4),
    makeTransfer("t4", MOCK.exchange, center, "250000000000000000000", "RH", 6),
    makeTransfer("t5", center, MOCK.tokenX, "1000000000", "USDC", 8),
  ];
}

export function mockWalletGraph(centerAddress: string): NestGraph {
  const center = makeNode(centerAddress, ["whale"], {
    isCenter: true,
    level: 0,
    balanceUsd: 1_245_000,
    txCount: 847,
    nickname: "Primary Trader",
  });

  const neighbors: NestNode[] = [
    makeNode(MOCK.lp, ["liquidity_pair"], { level: 1, balanceUsd: 4_200_000, nickname: "RH/USDC LP" }),
    makeNode(MOCK.walletB, ["whale"], { level: 1, balanceUsd: 890_000, txCount: 312 }),
    makeNode(MOCK.walletC, [], { level: 1, balanceUsd: 45_000, txCount: 89 }),
    makeNode(MOCK.exchange, ["exchange"], { level: 1, balanceUsd: 12_000_000, nickname: "Robinhood Hot Wallet" }),
    makeNode(MOCK.bridge, ["bridge"], { level: 1, txCount: 156 }),
    makeNode(MOCK.tokenX, ["contract"], { level: 1, nickname: "USDC", category: "token_contract" }),
    makeNode(MOCK.router, ["robinhood_router"], { level: 2, category: "exchange" }),
    makeNode(MOCK.walletD, [], { level: 2, txCount: 34, bundledWith: [MOCK.walletE] }),
    makeNode(MOCK.walletE, [], { level: 2, txCount: 31, bundledWith: [MOCK.walletD] }),
  ];

  const edges: NestEdge[] = [
    { id: "e1", source: MOCK.lp, target: centerAddress, value: "5000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 42, direction: "in" },
    { id: "e2", source: centerAddress, target: MOCK.walletB, value: "1200000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 28, direction: "out" },
    { id: "e3", source: centerAddress, target: MOCK.walletC, value: "800000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 19, direction: "out" },
    { id: "e4", source: MOCK.exchange, target: centerAddress, value: "250000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 15, direction: "in" },
    { id: "e5", source: centerAddress, target: MOCK.tokenX, value: "1000000000", tokenSymbol: "USDC", tokenAddress: MOCK.tokenX, txCount: 12, direction: "swap" },
    { id: "e6", source: MOCK.bridge, target: centerAddress, value: "50000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 8, direction: "in" },
    { id: "e7", source: MOCK.router, target: MOCK.lp, value: "2000000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 56 },
    { id: "e8", source: MOCK.walletD, target: MOCK.walletE, value: "100000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 5 },
  ];

  return {
    nodes: [center, ...neighbors],
    edges,
    centerAddress,
    viewMode: "wallet",
    generatedAt: NOW,
  };
}

export function mockTokenDetails(address: string): TokenDetails {
  return {
    address,
    symbol: "RH",
    name: "Robinhood Token",
    decimals: 18,
    totalSupply: "1000000000000000000000000000",
    holderCount: 14_832,
    labels: ["contract"],
    deployer: MOCK.deployer,
    pairAddress: MOCK.lp,
    lpAddress: MOCK.lp,
    burnAddress: MOCK.burn,
    treasuryAddress: MOCK.treasury,
    liquidityUsd: 8_400_000,
    topHolders: mockHolders(),
    recentTransfers: [
      makeTransfer("tt1", MOCK.deployer, MOCK.walletA, "50000000000000000000000000", "RH", 30),
      makeTransfer("tt2", MOCK.walletA, MOCK.lp, "10000000000000000000000", "RH", 5),
      makeTransfer("tt3", MOCK.exchange, MOCK.walletB, "5000000000000000000000", "RH", 2),
    ],
    bundles: [
      {
        id: "mock-both-de",
        reason: "both",
        members: [MOCK.walletD, MOCK.walletE],
        sharedFunder: MOCK.deployer,
        windowStart: NOW - 25 * 60_000,
        windowEnd: NOW - 20 * 60_000,
        label: "Bundled · funding + early buy",
      },
      {
        id: "mock-early-ab",
        reason: "early_buy",
        members: [MOCK.walletA, MOCK.walletB, MOCK.walletC],
        windowStart: NOW - 28 * 60_000,
        windowEnd: NOW - 22 * 60_000,
        label: "Early buy wave 1",
      },
    ],
  };
}

export function mockHolders(): HolderRecord[] {
  return [
    { address: MOCK.lp, balance: "180000000000000000000000000", share: 0.18, labels: ["liquidity_pair"], nickname: "RH/USDC LP" },
    { address: MOCK.treasury, balance: "120000000000000000000000000", share: 0.12, labels: ["treasury"] },
    { address: MOCK.walletA, balance: "85000000000000000000000000", share: 0.085, labels: ["whale"] },
    { address: MOCK.walletB, balance: "62000000000000000000000000", share: 0.062, labels: ["whale"] },
    { address: MOCK.deployer, balance: "45000000000000000000000000", share: 0.045, labels: ["deployer"] },
    { address: MOCK.exchange, balance: "38000000000000000000000000", share: 0.038, labels: ["exchange"] },
    { address: MOCK.burn, balance: "25000000000000000000000000", share: 0.025, labels: ["burn"] },
    { address: MOCK.walletC, balance: "12000000000000000000000000", share: 0.012, labels: [] },
    { address: MOCK.walletD, balance: "8000000000000000000000000", share: 0.008, labels: [] },
    { address: MOCK.walletE, balance: "7500000000000000000000000", share: 0.0075, labels: [] },
  ];
}

export function mockTokenGraph(tokenAddress: string): NestGraph {
  const holders = mockHolders();
  const center = makeNode(tokenAddress, ["contract"], {
    isCenter: true,
    level: 0,
    category: "token_contract",
    nickname: "RH",
  });

  const nodes: NestNode[] = [
    center,
    ...holders.map((h, i) =>
      makeNode(h.address, h.labels ?? [], {
        level: i < 4 ? 1 : 2,
        holderShare: h.share,
        balanceUsd: h.share * 10_000_000,
        nickname: h.nickname,
        bundledWith:
          h.address === MOCK.walletD
            ? [MOCK.walletE]
            : h.address === MOCK.walletE
              ? [MOCK.walletD]
              : h.address === MOCK.walletA
                ? [MOCK.walletB, MOCK.walletC]
                : h.address === MOCK.walletB
                  ? [MOCK.walletA, MOCK.walletC]
                  : h.address === MOCK.walletC
                    ? [MOCK.walletA, MOCK.walletB]
                    : undefined,
      }),
    ),
    makeNode(MOCK.deployer, ["deployer"], { level: 1, nickname: "Deployer" }),
    makeNode(MOCK.router, ["robinhood_router"], { level: 2, category: "exchange" }),
  ];

  const edges: NestEdge[] = [
    { id: "te1", source: MOCK.deployer, target: MOCK.walletA, value: "50000000000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 1 },
    { id: "te2", source: MOCK.walletA, target: MOCK.lp, value: "10000000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 3 },
    { id: "te3", source: MOCK.walletB, target: MOCK.lp, value: "8000000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 2 },
    { id: "te4", source: MOCK.walletD, target: MOCK.walletE, value: "500000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 8 },
    { id: "te5", source: MOCK.exchange, target: MOCK.walletB, value: "5000000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 4 },
    { id: "te6", source: MOCK.treasury, target: MOCK.walletC, value: "2000000000000000000000", tokenSymbol: "RH", tokenAddress: DEMO_TOKEN, txCount: 2 },
  ];

  return {
    nodes,
    edges,
    centerAddress: tokenAddress,
    viewMode: "token",
    generatedAt: NOW,
  };
}

export function mockExpandGraph(address: string, viewMode: ViewMode): NestGraph {
  const satellite = makeNode(
    `0x${address.slice(2, 10)}ab${"cd".repeat(15)}`.slice(0, 42),
    [],
    { level: 2, txCount: 7, balanceUsd: 12_000 },
  );

  return {
    nodes: [satellite],
    edges: [
      {
        id: `exp-${address.slice(-6)}`,
        source: address,
        target: satellite.address,
        value: "1000000000000000000",
        tokenSymbol: "RH",
        txCount: 7,
      },
    ],
    centerAddress: address,
    viewMode,
    generatedAt: NOW,
  };
}

export function mockLabels(addresses: string[]): NestLabel[] {
  const known: Record<string, NestLabel> = {
    [MOCK.lp.toLowerCase()]: { address: MOCK.lp, labels: ["liquidity_pair"], nickname: "RH/USDC LP" },
    [MOCK.exchange.toLowerCase()]: { address: MOCK.exchange, labels: ["exchange"], nickname: "Robinhood Hot Wallet" },
    [MOCK.bridge.toLowerCase()]: { address: MOCK.bridge, labels: ["bridge"] },
    [MOCK.deployer.toLowerCase()]: { address: MOCK.deployer, labels: ["deployer"] },
    [MOCK.treasury.toLowerCase()]: { address: MOCK.treasury, labels: ["treasury"] },
    [MOCK.burn.toLowerCase()]: { address: MOCK.burn, labels: ["burn"] },
    [MOCK.router.toLowerCase()]: { address: MOCK.router, labels: ["robinhood_router"] },
  };

  return addresses.map((a) => {
    const key = a.toLowerCase();
    return known[key] ?? { address: a, labels: ["unknown"] };
  });
}

export function mockSearchSuggestions(query: string): SearchSuggestion[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];

  const all: SearchSuggestion[] = [
    { type: "wallet", address: MOCK.walletA, display: "Primary Trader", subtitle: MOCK.walletA },
    { type: "wallet", address: MOCK.walletB, display: "Whale Wallet B", subtitle: MOCK.walletB },
    { type: "token", address: MOCK.tokenX, symbol: "USDC", display: "USDC", subtitle: MOCK.tokenX },
    { type: "token", address: DEMO_TOKEN, symbol: "RH", display: "RH — Robinhood Token", subtitle: DEMO_TOKEN },
    { type: "label", label: "exchange", display: "Exchange", subtitle: "Label filter" },
    { type: "label", label: "liquidity_pair", display: "Liquidity Pair", subtitle: "Label filter" },
    { type: "wallet", address: MOCK.lp, display: "RH/USDC LP", subtitle: MOCK.lp },
  ];

  return all.filter(
    (s) =>
      s.display.toLowerCase().includes(q) ||
      s.subtitle?.toLowerCase().includes(q) ||
      s.address?.toLowerCase().includes(q) ||
      s.symbol?.toLowerCase().includes(q),
  ).slice(0, 8);
}

export const DEMO_WALLET = "0x821225A238D9748F7f8Ade72a44A8d0756E03454";
export const DEMO_TOKEN = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
