import { beforeEach, describe, expect, it, vi } from "vitest";
import { WalletService } from "@/blockchain/services/wallet-service";
import type { WalletBalanceEntry } from "@/blockchain/services/wallet-service";
import type { BlockchainProvider } from "@/blockchain/interfaces/blockchain-provider";
import type { IndexerPort } from "@/blockchain/interfaces/indexer-port";
import {
  fetchExplorerAddressTokens,
  fetchExplorerCoinPrice,
  fetchExplorerTokenTransfers,
  type ExplorerTokenTransfer,
} from "@/lib/maps/explorer-maps";
import { fetchNestLocalCandleCloses } from "@/lib/prices/nest-local-candles";
import type { GeckoOhlcvPoint } from "@/lib/prices/geckoterminal";

/**
 * Characterization tests for the wallet PnL average-cost accounting in
 * WalletService.getPnl — the money number on /wallet, served by
 * /api/wallet-pnl. These pin CURRENT behavior (including its rough edges,
 * each flagged inline) so a sign error or a valuation swap cannot land
 * silently. No scenario here asserts what the accounting *should* do beyond
 * what the code does today.
 *
 * All upstreams are mocked at the module boundary; getBalances and the
 * private Nest-trades fetch are stubbed per instance so no test touches the
 * network or the backend.
 */

// The service resolves WETH from env at call time; lib/env snapshots
// process.env at module load, so the address must exist before any import
// runs. vi.hoisted executes ahead of the hoisted vi.mock/import block.
const WETH = vi.hoisted(() => {
  const addr = "0x2222222222222222222222222222222222222222";
  process.env.WRAPPED_NATIVE_ADDRESS = addr;
  return addr;
});

vi.mock("@/lib/maps/explorer-maps", () => ({
  fetchExplorerCoinPrice: vi.fn(async () => 2000),
  fetchExplorerAddressTokens: vi.fn(async () => []),
  fetchExplorerTokenTransfers: vi.fn(async () => []),
}));

vi.mock("@/lib/prices/nest-local-candles", () => ({
  fetchNestLocalCandleCloses: vi.fn(async () => new Map()),
}));

// Keep priceFromOhlcv real (pure lookup); only the network fetchers are cut.
vi.mock("@/lib/prices/geckoterminal", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/prices/geckoterminal")>();
  return {
    ...actual,
    fetchGeckoTerminalPrices: vi.fn(async () => new Map()),
    fetchGeckoTerminalOhlcv: vi.fn(async () => new Map()),
  };
});

// Digit-only addresses checksum to themselves, so assertions never depend on
// EIP-55 casing.
const WALLET = "0x4444444444444444444444444444444444444444";
const MEME = "0x1111111111111111111111111111111111111111";
const MEME2 = "0x5555555555555555555555555555555555555555";
const USDC = "0x3333333333333333333333333333333333333333";
const PEPE = "0x6666666666666666666666666666666666666666";
const POOL = "0x9999999999999999999999999999999999999999";

const DAY = 86_400;
// Recent-but-not-today base timestamp keeps the chart's carry-forward loop
// short and stays clear of the 2-day hourly-candle branch.
const T0 = Math.floor(Date.now() / 1000) - 4 * DAY;

/** Matches the private NestTradeDto consumed by getPnl's Path A. */
interface NestTrade {
  block?: number;
  logIndex?: number;
  ts: number;
  txHash: string;
  sender: string;
  recipient: string;
  side: "buy" | "sell";
  base: { address: string; symbol: string };
  quote: { address: string; symbol: string };
  baseAmount: number;
  quoteAmount: number;
  amountUsd: number | null;
  priceUsd: number | null;
}

let txSeq = 0;

function nestTrade(o: {
  block?: number;
  logIndex?: number;
  ts?: number;
  side: "buy" | "sell";
  baseAmount: number;
  quoteAmount: number;
  base?: { address: string; symbol: string };
  quote?: { address: string; symbol: string };
}): NestTrade {
  txSeq += 1;
  return {
    block: o.block,
    logIndex: o.logIndex,
    ts: o.ts ?? T0 + txSeq * 60,
    txHash: `0xtx${txSeq}`,
    sender: WALLET,
    recipient: WALLET,
    side: o.side,
    base: o.base ?? { address: MEME, symbol: "MEME" },
    quote: o.quote ?? { address: USDC, symbol: "USDC" },
    baseAmount: o.baseAmount,
    quoteAmount: o.quoteAmount,
    // Deliberately misleading values: getPnl ignores amountUsd/priceUsd and
    // re-derives USD from the quote leg. A test failing here means the
    // valuation source changed.
    amountUsd: 999_999,
    priceUsd: 999_999,
  };
}

function transfer(o: {
  hash: string;
  from: string;
  to: string;
  tokenAddress: string;
  tokenSymbol: string | null;
  quantity: number;
  timestamp: number;
  blockNumber?: number;
  logIndex?: number;
}): ExplorerTokenTransfer {
  return {
    ...o,
    tokenName: null,
    value: "0",
    decimals: 18,
    priceUsd: null,
  };
}

/** getPnl's surface plus the two collaborators the tests stub. */
type TestableWalletService = {
  getPnl: WalletService["getPnl"];
  getBalances: WalletService["getBalances"];
  fetchNestWalletTrades: (address: string, limit: number) => Promise<NestTrade[]>;
};

function makeService(opts?: {
  nestTrades?: NestTrade[];
  balances?: WalletBalanceEntry[];
}): TestableWalletService {
  const provider = { isConfigured: () => false } as unknown as BlockchainProvider;
  const indexer = {} as unknown as IndexerPort;
  const service = new WalletService(provider, indexer) as unknown as TestableWalletService;
  vi.spyOn(service, "getBalances").mockResolvedValue({
    address: WALLET,
    balances: opts?.balances ?? [],
  });
  vi.spyOn(service, "fetchNestWalletTrades").mockResolvedValue(
    opts?.nestTrades ?? [],
  );
  return service;
}

beforeEach(() => {
  txSeq = 0;
  vi.clearAllMocks();
  vi.mocked(fetchExplorerCoinPrice).mockResolvedValue(2000);
  vi.mocked(fetchExplorerAddressTokens).mockResolvedValue([]);
  vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([]);
  vi.mocked(fetchNestLocalCandleCloses).mockResolvedValue(new Map());
});

describe("WalletService.getPnl — Path A (Nest DEX swaps)", () => {
  it("orders same-timestamp indexed swaps by block and log index", async () => {
    const service = makeService({ nestTrades: [
      nestTrade({ side: "sell", baseAmount: 10, quoteAmount: 200, ts: T0, block: 10, logIndex: 2 }),
      nestTrade({ side: "buy", baseAmount: 10, quoteAmount: 100, ts: T0, block: 10, logIndex: 1 }),
    ] });
    expect((await service.getPnl(WALLET)).realizedPnlUsd).toBe(100);
  });

  it("values a stable-quoted buy at face value and reports position + average cost", async () => {
    const service = makeService({
      nestTrades: [
        nestTrade({
          side: "buy",
          baseAmount: 100,
          quoteAmount: 250,
          quote: { address: USDC, symbol: "USDT" },
        }),
      ],
    });

    const pnl = await service.getPnl(WALLET);

    expect(pnl.tokens).toHaveLength(1);
    expect(pnl.tokens[0]).toMatchObject({
      assetId: MEME,
      totalBoughtQty: 100,
      totalBoughtUsd: 250,
      totalSoldQty: 0,
      totalSoldUsd: 0,
      avgCostPerToken: 2.5,
      realizedPnl: 0,
      tradeCount: 1,
    });
    expect(pnl.realizedPnlUsd).toBe(0);
    expect(pnl.note).toBe("PnL from Nest DEX swaps (WETH × ETH price).");
  });

  it("values a WETH-quoted buy at quote amount × live ETH price", async () => {
    const service = makeService({
      nestTrades: [
        nestTrade({
          side: "buy",
          baseAmount: 100,
          quoteAmount: 0.05,
          quote: { address: WETH, symbol: "WETH" },
        }),
      ],
    });

    const pnl = await service.getPnl(WALLET);

    // 0.05 WETH × $2,000 = $100 → avg cost $1/token.
    expect(pnl.tokens[0]).toMatchObject({
      totalBoughtQty: 100,
      totalBoughtUsd: 100,
      avgCostPerToken: 1,
    });
  });

  it("does not reuse priced inventory after an unpriced sell", async () => {
    const service = makeService({ nestTrades: [
      nestTrade({ side: "buy", baseAmount: 10, quoteAmount: 100 }),
      nestTrade({ side: "sell", baseAmount: 10, quoteAmount: 1,
        quote: { address: MEME, symbol: "OTHER" } }),
      nestTrade({ side: "sell", baseAmount: 10, quoteAmount: 1000 }),
    ] });
    const pnl = await service.getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(0);
    expect(pnl.note).toMatch(/incomplete.*unpriced sells/i);
  });

  it("drops WETH-quoted trades entirely when the ETH price is unavailable", async () => {
    vi.mocked(fetchExplorerCoinPrice).mockResolvedValue(null);
    const service = makeService({
      nestTrades: [
        nestTrade({
          side: "buy",
          baseAmount: 100,
          quoteAmount: 0.05,
          quote: { address: WETH, symbol: "WETH" },
        }),
      ],
    });

    const pnl = await service.getPnl(WALLET);

    // Current behavior: the trade vanishes rather than being priced later —
    // an ETH-price outage silently understates history for WETH pairs.
    expect(pnl.tokens).toHaveLength(0);
    expect(pnl.realizedPnlUsd).toBe(0);
    expect(pnl.note).toBe("No priced trade history found for PnL yet.");
  });

  it("drops trades quoted in a non-WETH, non-stable token even when amountUsd is present", async () => {
    const service = makeService({
      nestTrades: [
        nestTrade({
          side: "buy",
          baseAmount: 100,
          quoteAmount: 500,
          quote: { address: PEPE, symbol: "PEPE" },
        }),
      ],
    });

    const pnl = await service.getPnl(WALLET);

    expect(pnl.tokens).toHaveLength(0);
  });

  it("realizes sells against lifetime average cost, not FIFO, applied in timestamp order", async () => {
    // Deliberately out of chronological order in the array: getPnl must sort
    // by ts before applying, or the sell would see only the first buy's basis.
    const service = makeService({
      nestTrades: [
        nestTrade({ ts: T0 + 300, side: "sell", baseAmount: 50, quoteAmount: 200 }),
        nestTrade({ ts: T0 + 100, side: "buy", baseAmount: 100, quoteAmount: 100 }),
        nestTrade({ ts: T0 + 200, side: "buy", baseAmount: 100, quoteAmount: 300 }),
      ],
    });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    // Average cost = $400 / 200 = $2. Selling 50 for $200 realizes
    // $200 − 50×$2 = $100. FIFO against the $1 lot would say $150.
    expect(token.realizedPnl).toBe(100);
    expect(pnl.realizedPnlUsd).toBe(100);
    // Sells do not consume the bought totals, so average cost stays the
    // lifetime $2 — exactly the basis the wallet page marks unrealized PnL
    // against.
    expect(token.avgCostPerToken).toBe(2);
    expect(token.totalSoldQty).toBe(50);
    expect(token.totalSoldUsd).toBe(200);
    // The reported trade list is newest-first.
    expect(token.trades[0]).toMatchObject({ side: "sell", qty: 50 });
  });

  it("records a sell with no prior buys without realizing any PnL", async () => {
    const service = makeService({
      nestTrades: [nestTrade({ side: "sell", baseAmount: 50, quoteAmount: 100 })],
    });

    const pnl = await service.getPnl(WALLET);

    // avg is 0 with no buys, so the $100 of proceeds realizes nothing — the
    // trade is kept for history but contributes zero PnL.
    expect(pnl.tokens[0]).toMatchObject({
      totalBoughtQty: 0,
      totalSoldQty: 50,
      totalSoldUsd: 100,
      avgCostPerToken: 0,
      realizedPnl: 0,
      tradeCount: 1,
    });
  });

  it("an oversell realizes PnL only on tracked inventory — unseen basis scores nothing (owner policy 2026-08-23)", async () => {
    // Candles let markPortfolio price the chart so the clamp is observable.
    vi.mocked(fetchNestLocalCandleCloses).mockResolvedValue(
      new Map<string, GeckoOhlcvPoint[]>([
        [MEME, [{ t: T0 - DAY, close: 1 }]],
      ]),
    );
    const service = makeService({
      nestTrades: [
        nestTrade({ ts: T0, side: "buy", baseAmount: 10, quoteAmount: 10 }),
        nestTrade({ ts: T0 + 3600, side: "sell", baseAmount: 100, quoteAmount: 200 }),
      ],
    });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    // Only 10 of the 100 sold were ever seen bought: the covered slice earns
    // its pro-rata proceeds minus basis — 200×(10/100) − 10×$1 = $10. The
    // other 90 tokens' $180 of proceeds have no known basis and realize
    // NOTHING (the same rule as a sell with no prior buys). Pre-history
    // whales no longer mint phantom leaderboard profit.
    expect(token.realizedPnl).toBe(10);
    // The raw bought/sold totals stay factual history — they may net
    // negative; only the PnL engine's tracked position floors at zero.
    expect(token.totalBoughtQty - token.totalSoldQty).toBe(-90);
    // The value chart's inventory replay clamps at zero as before.
    expect(pnl.valueChart.length).toBeGreaterThan(0);
    for (const point of pnl.valueChart) {
      expect(point.value).toBeGreaterThanOrEqual(0);
    }
    expect(pnl.valueChart[pnl.valueChart.length - 1]!.value).toBe(0);
  });

  it("buys after an oversell rebuild tracked inventory from zero, so later round-trips still score", async () => {
    const service = makeService({
      nestTrades: [
        // Oversell era: 10 bought, 100 sold → tracked position floors at 0.
        nestTrade({ ts: T0, side: "buy", baseAmount: 10, quoteAmount: 10 }),
        nestTrade({ ts: T0 + 3600, side: "sell", baseAmount: 100, quoteAmount: 200 }),
        // Fresh round-trip: buy 50, sell 50 — fully covered by rebuilt
        // inventory, so it realizes normally against the lifetime average
        // ((10+50)/(10+50) = $1): $120 − 50×$1 = $70.
        nestTrade({ ts: T0 + 7200, side: "buy", baseAmount: 50, quoteAmount: 50 }),
        nestTrade({ ts: T0 + 10800, side: "sell", baseAmount: 50, quoteAmount: 120 }),
      ],
    });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    // $10 from the oversell's covered slice + $70 from the clean round-trip.
    expect(token.realizedPnl).toBe(80);
  });

  it("keeps dust-sized trades (no minimum size) and drops trades whose quote value is zero", async () => {
    const service = makeService({
      nestTrades: [
        // Dust buy: 1e-12 tokens for 1e-9 USDC — recorded as-is.
        nestTrade({ side: "buy", baseAmount: 1e-12, quoteAmount: 1e-9 }),
        // Zero-cost acquisition (airdrop-shaped): quote leg is 0 — dropped
        // before it ever reaches the accumulator.
        nestTrade({ side: "buy", baseAmount: 500, quoteAmount: 0 }),
      ],
    });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    expect(token.tradeCount).toBe(1);
    expect(token.totalBoughtQty).toBeCloseTo(1e-12, 20);
    expect(token.totalBoughtUsd).toBeCloseTo(1e-9, 15);
    expect(token.avgCostPerToken).toBeCloseTo(1000, 6);
  });

  it("caps the reported trade list at 40 while tradeCount counts everything", async () => {
    const trades = Array.from({ length: 45 }, (_, i) =>
      nestTrade({ ts: T0 + i * 60, side: "buy", baseAmount: 1, quoteAmount: 1 }),
    );
    const service = makeService({ nestTrades: trades });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    expect(token.tradeCount).toBe(45);
    expect(token.trades).toHaveLength(40);
    expect(token.totalBoughtQty).toBe(45);
  });

  it("sums realized PnL across tokens", async () => {
    const service = makeService({
      nestTrades: [
        // MEME: buy 100 @ $1, sell 50 @ $2 → +$50 realized.
        nestTrade({ ts: T0 + 100, side: "buy", baseAmount: 100, quoteAmount: 100 }),
        nestTrade({ ts: T0 + 200, side: "sell", baseAmount: 50, quoteAmount: 100 }),
        // MEME2: buy 100 @ $2, sell 50 for $60 → $60 − 50×$2 = −$40.
        nestTrade({
          ts: T0 + 300,
          side: "buy",
          baseAmount: 100,
          quoteAmount: 200,
          base: { address: MEME2, symbol: "MEME2" },
        }),
        nestTrade({
          ts: T0 + 400,
          side: "sell",
          baseAmount: 50,
          quoteAmount: 60,
          base: { address: MEME2, symbol: "MEME2" },
        }),
      ],
    });

    const pnl = await service.getPnl(WALLET);

    expect(pnl.tokens).toHaveLength(2);
    expect(pnl.realizedPnlUsd).toBeCloseTo(10, 9);
  });

  it("reports the avg-cost inputs the wallet page derives unrealized PnL from, and pins today's chart point to live balance value", async () => {
    const balance: WalletBalanceEntry = {
      assetId: MEME,
      symbol: "MEME",
      balance: 50,
      locked: 0,
      priceUsd: 3,
      valueUsd: 150,
      image: "https://img.example/meme.png",
    };
    const service = makeService({
      balances: [balance],
      nestTrades: [
        nestTrade({ ts: T0 + 100, side: "buy", baseAmount: 100, quoteAmount: 100 }),
        nestTrade({ ts: T0 + 200, side: "sell", baseAmount: 50, quoteAmount: 100 }),
      ],
    });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    // The finding's golden scenario: buy 100 @ $1, sell 50 @ $2.
    expect(token.realizedPnl).toBe(50);
    expect(token.avgCostPerToken).toBe(1);
    // Symbol/image are enriched from the live balance entry.
    expect(token.symbol).toBe("MEME");
    expect(token.image).toBe("https://img.example/meme.png");

    // The unrealized number itself lives client-side (WalletClient.tsx
    // visibleHoldings): costedQty = min(balance, bought − sold), unrealized =
    // costedQty × (price − avgCost). These service outputs are its only
    // inputs, so pin the derivation: 50 held @ $3 against $1 avg → $100.
    const bookQty = Math.max(0, token.totalBoughtQty - token.totalSoldQty);
    const costedQty = Math.min(balance.balance, bookQty);
    const unrealized = costedQty * ((balance.priceUsd ?? 0) - token.avgCostPerToken);
    expect(unrealized).toBe(100);
    expect(token.realizedPnl + unrealized).toBe(150);

    // Today's chart point is pinned to the live portfolio value.
    const last = pnl.valueChart[pnl.valueChart.length - 1]!;
    expect(last.value).toBe(150);
  });
});

describe("WalletService.getPnl — Path B (transfer reconstruction)", () => {
  it.each([false, true])("retires ambiguous legacy inventory before later trades with reversed input=%s", async (reverse) => {
    const row = (hash: string, tokenAddress: string, tokenSymbol: string, quantity: number,
      incoming: boolean, timestamp: number) => transfer({ hash, tokenAddress, tokenSymbol, quantity,
        from: incoming ? POOL : WALLET, to: incoming ? WALLET : POOL, timestamp });
    const tied = [
      row("0xbuy", MEME, "MEME", 10, true, T0 * 1000),
      row("0xbuy", USDC, "USDC", 100, false, T0 * 1000),
      row("0xunpriced", MEME, "MEME", 10, false, T0 * 1000),
    ];
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      ...(reverse ? tied.reverse() : tied),
      row("0xsell", MEME, "MEME", 10, false, (T0 + 60) * 1000),
      row("0xsell", USDC, "USDC", 1000, true, (T0 + 60) * 1000),
      row("0xnewbuy", MEME, "MEME", 10, true, (T0 + 120) * 1000),
      row("0xnewbuy", USDC, "USDC", 100, false, (T0 + 120) * 1000),
      row("0xnewsell", MEME, "MEME", 10, false, (T0 + 180) * 1000),
      row("0xnewsell", USDC, "USDC", 200, true, (T0 + 180) * 1000),
    ]);
    const pnl = await makeService().getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(100);
    expect(pnl.note).toMatch(/incomplete.*unpriced sells/i);
  });

  it.each([false, true])("ignores self-transfers with historical prices available=%s", async (historical) => {
    if (historical) vi.mocked(fetchNestLocalCandleCloses).mockResolvedValue(new Map([[MEME.toLowerCase(), [
      { t: T0, close: 10 },
    ]]]));
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      transfer({ hash: "0xself", tokenAddress: MEME, tokenSymbol: "MEME", quantity: 10,
        from: WALLET, to: WALLET, timestamp: T0 * 1000 }),
      ...(!historical ? [transfer({ hash: "0xself", tokenAddress: USDC, tokenSymbol: "USDC", quantity: 100,
        from: WALLET, to: POOL, timestamp: T0 * 1000 })] : []),
      transfer({ hash: "0xsell", tokenAddress: MEME, tokenSymbol: "MEME", quantity: 10,
        from: WALLET, to: POOL, timestamp: (T0 + 60) * 1000 }),
      transfer({ hash: "0xsell", tokenAddress: USDC, tokenSymbol: "USDC", quantity: 1000,
        from: POOL, to: WALLET, timestamp: (T0 + 60) * 1000 }),
    ]);
    const pnl = await makeService().getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(0);
    expect(pnl.tokens[0]?.totalBoughtQty).toBe(0);
  });

  it("retires unpriced outgoing inventory between two paired trades", async () => {
    const service = makeService();
    const row = (hash: string, tokenAddress: string, tokenSymbol: string, quantity: number,
      incoming: boolean, timestamp: number) => transfer({ hash, tokenAddress, tokenSymbol, quantity,
        from: incoming ? POOL : WALLET, to: incoming ? WALLET : POOL, timestamp });
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      row("0xbuy", MEME, "MEME", 10, true, T0 * 1000),
      row("0xbuy", USDC, "USDC", 100, false, T0 * 1000),
      row("0xunpriced", MEME, "MEME", 10, false, (T0 + 60) * 1000),
      row("0xsell", MEME, "MEME", 10, false, (T0 + 120) * 1000),
      row("0xsell", USDC, "USDC", 1000, true, (T0 + 120) * 1000),
    ]);
    const pnl = await service.getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(0);
    expect(pnl.note).toMatch(/incomplete.*unpriced sells/i);
  });

  it("ignores a zero-value transfer out, which anyone can emit from the wallet (review 96b-6)", async () => {
    // Address poisoning: standard ERC-20s allow transferFrom(wallet, x, 0)
    // with no allowance, so a stranger's 0-amount row must not retire the
    // wallet's inventory. Buy 100 MEME for $100, the poisoning row, then sell
    // all 100 for $300: $200 realized, and the PnL is complete.
    const ATTACKER = "0x7777777777777777777777777777777777777777";
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      transfer({ hash: "0xh1", from: WALLET, to: POOL, tokenAddress: USDC, tokenSymbol: "USDC", quantity: 100,
        timestamp: T0 * 1000, blockNumber: 1, logIndex: 0 }),
      transfer({ hash: "0xh1", from: POOL, to: WALLET, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 100,
        timestamp: T0 * 1000, blockNumber: 1, logIndex: 1 }),
      transfer({ hash: "0xpoison", from: WALLET, to: ATTACKER, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 0,
        timestamp: (T0 + 60) * 1000, blockNumber: 2, logIndex: 0 }),
      transfer({ hash: "0xh2", from: WALLET, to: POOL, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 100,
        timestamp: (T0 + 120) * 1000, blockNumber: 3, logIndex: 0 }),
      transfer({ hash: "0xh2", from: POOL, to: WALLET, tokenAddress: USDC, tokenSymbol: "USDC", quantity: 300,
        timestamp: (T0 + 120) * 1000, blockNumber: 3, logIndex: 1 }),
    ]);
    const pnl = await makeService().getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(200);
    expect(pnl.note ?? "").not.toMatch(/incomplete/i);
  });

  it.each([true, false])("handles tied transfers with chain position available=%s", async (withPosition) => {
    const service = makeService();
    const make = (hash: string, tokenAddress: string, tokenSymbol: string, quantity: number, incoming: boolean, logIndex: number) =>
      transfer({ hash, tokenAddress, tokenSymbol, quantity, from: incoming ? POOL : WALLET,
        to: incoming ? WALLET : POOL, timestamp: T0 * 1000,
        ...(withPosition ? { blockNumber: 10, logIndex } : {}) });
    // Deliberately newest-first, including the unpriced outgoing middle tx.
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      make("0xsell", USDC, "USDC", 1000, true, 4),
      make("0xsell", MEME, "MEME", 10, false, 3),
      make("0xunpriced", MEME, "MEME", 10, false, 2),
      make("0xbuy", MEME, "MEME", 10, true, 1),
      make("0xbuy", USDC, "USDC", 100, false, 0),
    ]);
    const pnl = await service.getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(0);
    expect(pnl.note).toMatch(/incomplete.*unpriced sells/i);
  });

  it("orders candle-priced buys before later paired sells", async () => {
    const service = makeService();
    const buyTime = T0 * 1000;
    vi.mocked(fetchNestLocalCandleCloses).mockResolvedValue(new Map([[MEME.toLowerCase(), [
      { t: Math.floor(buyTime / 1000), close: 10 },
    ]]]));
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      transfer({ hash: "0xhistorical", tokenAddress: MEME, tokenSymbol: "MEME", quantity: 10,
        from: POOL, to: WALLET, timestamp: buyTime }),
      transfer({ hash: "0xsell", tokenAddress: MEME, tokenSymbol: "MEME", quantity: 10,
        from: WALLET, to: POOL, timestamp: buyTime + 60_000 }),
      transfer({ hash: "0xsell", tokenAddress: USDC, tokenSymbol: "USDC", quantity: 200,
        from: POOL, to: WALLET, timestamp: buyTime + 60_000 }),
    ]);
    const pnl = await service.getPnl(WALLET);
    expect(pnl.realizedPnlUsd).toBe(100);
  });

  it("reconstructs buys and sells from paired same-tx transfer legs", async () => {
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      // Buy: 0.05 WETH out, 100 MEME in, same tx.
      transfer({ hash: "0xh1", from: WALLET, to: POOL, tokenAddress: WETH, tokenSymbol: "WETH", quantity: 0.05, timestamp: T0 * 1000 }),
      transfer({ hash: "0xh1", from: POOL, to: WALLET, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 100, timestamp: T0 * 1000 }),
      // Sell: 50 MEME out, 150 USDC in, same tx.
      transfer({ hash: "0xh2", from: WALLET, to: POOL, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 50, timestamp: (T0 + 3600) * 1000 }),
      transfer({ hash: "0xh2", from: POOL, to: WALLET, tokenAddress: USDC, tokenSymbol: "USDC", quantity: 150, timestamp: (T0 + 3600) * 1000 }),
    ]);
    const service = makeService();

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    // Buy priced off the WETH counter-leg (0.05 × $2,000 = $100 → avg $1);
    // sell off the USDC leg at face → $150 − 50×$1 = $100 realized.
    expect(token).toMatchObject({
      assetId: MEME,
      totalBoughtQty: 100,
      totalBoughtUsd: 100,
      totalSoldQty: 50,
      totalSoldUsd: 150,
      avgCostPerToken: 1,
      realizedPnl: 100,
      tradeCount: 2,
    });
    expect(pnl.txCount).toBe(4);
    expect(pnl.note).toBe("PnL from transfer history priced with Nest candles.");
  });

  it("prices unpaired transfers from historical candle closes, not live spot", async () => {
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      transfer({ hash: "0xh1", from: POOL, to: WALLET, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 100, timestamp: T0 * 1000 }),
    ]);
    vi.mocked(fetchNestLocalCandleCloses).mockResolvedValue(
      new Map<string, GeckoOhlcvPoint[]>([
        [MEME, [{ t: T0 - 3600, close: 2 }]],
      ]),
    );
    // Live spot says $9 — the reconstruction must use the $2 candle close.
    const service = makeService({
      balances: [
        { assetId: MEME, symbol: "MEME", balance: 100, locked: 0, priceUsd: 9, valueUsd: 900 },
      ],
    });

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    expect(token.totalBoughtQty).toBe(100);
    expect(token.totalBoughtUsd).toBe(200);
    expect(token.avgCostPerToken).toBe(2);
    expect(token.trades[0]).toMatchObject({ side: "buy", counterToken: "ohlcv" });
  });

  it("realizes nothing when an airdropped (zero-cost, unpriceable) position is sold", async () => {
    vi.mocked(fetchExplorerTokenTransfers).mockResolvedValue([
      // Airdrop: inbound with no counter-leg and no candle history.
      transfer({ hash: "0xh1", from: POOL, to: WALLET, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 100, timestamp: T0 * 1000 }),
      // Later sale: 50 MEME out for 150 USDC.
      transfer({ hash: "0xh2", from: WALLET, to: POOL, tokenAddress: MEME, tokenSymbol: "MEME", quantity: 50, timestamp: (T0 + 3600) * 1000 }),
      transfer({ hash: "0xh2", from: POOL, to: WALLET, tokenAddress: USDC, tokenSymbol: "USDC", quantity: 150, timestamp: (T0 + 3600) * 1000 }),
    ]);
    const service = makeService();

    const pnl = await service.getPnl(WALLET);
    const token = pnl.tokens[0]!;

    // The airdrop leg is dropped (no candles, no counter-leg), so the sale
    // finds avg = 0 and realizes nothing — proceeds are never mistaken for
    // pure profit, but the $150 also never shows up as realized gain.
    expect(token).toMatchObject({
      totalBoughtQty: 0,
      totalBoughtUsd: 0,
      totalSoldQty: 50,
      totalSoldUsd: 150,
      avgCostPerToken: 0,
      realizedPnl: 0,
      tradeCount: 1,
    });
  });
});
