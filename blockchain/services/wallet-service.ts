import { formatEther, formatUnits, getAddress } from "viem";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { IndexerPort, WalletTx } from "../interfaces/indexer-port";
import { tryNormalizeAddress } from "../utils/address";
import {
  fetchExplorerAddressTokens,
  fetchExplorerCoinPrice,
  fetchExplorerTokenTransfers,
  type ExplorerTokenTransfer,
} from "@/lib/maps/explorer-maps";
import {
  fetchGeckoTerminalOhlcv,
  fetchGeckoTerminalPrices,
  priceFromOhlcv,
} from "@/lib/prices/geckoterminal";
import { fetchNestLocalCandleCloses } from "@/lib/prices/nest-local-candles";
import { env } from "@/lib/env";
import { nestApiHeaders } from "@/lib/http/nest-api";

const MAX_POSITION_USD = 5_000_000;
const STABLE_SYMBOLS = new Set(["usdc", "usdt", "usdg", "dai", "usd", "usdbc"]);

/** Run async work over items with a fixed concurrency limit. */
async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

interface NestTradeDto {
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

export interface WalletBalanceEntry {
  assetId: string;
  symbol: string;
  balance: number;
  locked: number;
  priceUsd?: number | null;
  valueUsd?: number | null;
  image?: string | null;
}

export interface WalletTokenPnl {
  symbol: string;
  assetId: string;
  image: string | null;
  totalBoughtQty: number;
  totalBoughtUsd: number;
  totalSoldQty: number;
  totalSoldUsd: number;
  avgCostPerToken: number;
  realizedPnl: number;
  tradeCount: number;
  trades: {
    date: string;
    side: "buy" | "sell";
    qty: number;
    usdValue: number;
    counterToken: string;
    txHash: string;
  }[];
}

/**
 * Per-token PnL accumulator shared by getPnl and the transfer-path helpers
 * (was quadruplicated inline in the helper signatures).
 */
type PnlAcc = {
  symbol: string;
  assetId: string;
  image: string | null;
  totalBoughtQty: number;
  totalBoughtUsd: number;
  totalSoldQty: number;
  totalSoldUsd: number;
  realizedPnl: number;
  /**
   * Tracked inventory, floored at zero (owner policy 2026-08-23): a sell
   * beyond what the ledger saw bought realizes PnL only on the covered
   * portion — proceeds of unseen-basis tokens score NOTHING, the same rule
   * as a sell with no prior buys. Buys after an oversell rebuild from zero,
   * so later genuine round-trips still score. The raw bought/sold totals
   * stay factual history and may net negative.
   */
  position: number;
  trades: WalletTokenPnl["trades"];
};

export class WalletService {
  constructor(
    private readonly provider: BlockchainProvider,
    private readonly indexer: IndexerPort
  ) {}

  async getNativeBalance(address: string): Promise<bigint> {
    const addr = tryNormalizeAddress(address);
    if (!addr) throw new Error("Invalid wallet address");
    return this.provider.getBalance(addr);
  }

  async getBalances(address: string): Promise<{
    address: string;
    balances: WalletBalanceEntry[];
  }> {
    const addr = tryNormalizeAddress(address);
    if (!addr) throw new Error("Invalid wallet address");

    const balances: WalletBalanceEntry[] = [];
    const config = this.provider.getConfig();
    const seen = new Set<string>();

    const [coinPrice, explorerTokens] = await Promise.all([
      fetchExplorerCoinPrice(),
      fetchExplorerAddressTokens(addr, 300),
    ]);

    // Native balance via RPC (authoritative)
    if (this.provider.isConfigured()) {
      try {
        const native = await this.provider.getBalance(addr);
        const formatted = Number(formatEther(native));
        if (formatted > 0) {
          const priceUsd = coinPrice;
          balances.push({
            assetId: "native",
            symbol: config.nativeCurrency.symbol,
            balance: formatted,
            locked: 0,
            priceUsd,
            valueUsd:
              priceUsd != null && priceUsd > 0 ? formatted * priceUsd : null,
            image: null,
          });
          seen.add("native");
        }
      } catch (e) {
        console.warn("[WalletService] native balance failed:", e);
      }
    }

    // ERC-20s from Nest explorer token_balances (with Nest-derived priceUsd when available)
    const missingPrice: string[] = [];
    for (const t of explorerTokens) {
      const tokenAddr = tryNormalizeAddress(t.tokenAddress);
      if (!tokenAddr) continue;
      const key = tokenAddr.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const balance = Number(t.balance);
      if (!(balance > 0)) continue;

      let priceUsd = t.priceUsd;
      // WETH ≈ native
      if (
        priceUsd == null &&
        env.WRAPPED_NATIVE_ADDRESS &&
        key === env.WRAPPED_NATIVE_ADDRESS.toLowerCase()
      ) {
        priceUsd = coinPrice;
      }
      if (priceUsd == null) missingPrice.push(tokenAddr);

      balances.push({
        assetId: getAddress(tokenAddr),
        symbol: t.symbol,
        balance,
        locked: 0,
        priceUsd,
        valueUsd:
          priceUsd != null && priceUsd > 0 ? balance * priceUsd : null,
        image: t.image,
      });
    }

    // Fill missing prices — Gecko multi first (few HTTP calls), then Nest
    // priceNative × ETH for leftovers. Nest-first fan-out saturates the API.
    if (missingPrice.length > 0) {
      try {
        const gecko = await fetchGeckoTerminalPrices(missingPrice);
        for (const b of balances) {
          if (b.priceUsd != null || b.assetId === "native") continue;
          const price = gecko[b.assetId.toLowerCase()];
          if (price == null || !(price > 0)) continue;
          const value = b.balance * price;
          if (!Number.isFinite(value) || value <= 0 || value > MAX_POSITION_USD)
            continue;
          b.priceUsd = price;
          b.valueUsd = value;
        }
      } catch (e) {
        console.warn("[WalletService] gecko price backfill failed:", e);
      }
    }

    const stillMissing = balances
      .filter((b) => b.assetId !== "native" && b.priceUsd == null)
      .map((b) => b.assetId)
      .slice(0, 40);
    if (stillMissing.length > 0 && coinPrice != null && coinPrice > 0) {
      const nestBase = (env.NEST_API_URL ?? "").replace(/\/$/, "");
      if (nestBase) {
        await mapPool(stillMissing, 3, async (tokenAddr) => {
          const bal = balances.find(
            (b) => b.assetId.toLowerCase() === tokenAddr.toLowerCase()
          );
          if (!bal || bal.priceUsd != null) return;
          try {
            const res = await fetch(
              `${nestBase}/tokens/${encodeURIComponent(tokenAddr.toLowerCase())}?lite=1`,
              { headers: nestApiHeaders(), signal: AbortSignal.timeout(5_000) }
            );
            if (!res.ok) return;
            const stats = (await res.json()) as {
              priceNative?: number | null;
              logoUrl?: string | null;
              image?: string | null;
            };
            const priceNative = Number(stats.priceNative);
            if (!Number.isFinite(priceNative) || !(priceNative > 0)) return;
            const price = priceNative * coinPrice;
            const value = bal.balance * price;
            if (!Number.isFinite(value) || value <= 0 || value > MAX_POSITION_USD)
              return;
            bal.priceUsd = price;
            bal.valueUsd = value;
            if (!bal.image) bal.image = stats.logoUrl ?? stats.image ?? null;
          } catch {
            /* skip */
          }
        });
      }
    }

    // Drop valuations that are obviously fantasy
    for (const b of balances) {
      if (b.assetId === "native") continue;
      if (b.valueUsd != null && b.valueUsd > MAX_POSITION_USD) {
        b.priceUsd = null;
        b.valueUsd = null;
      }
    }

    // Fallback: indexer holdings list + RPC balances (covers explorers without token API)
    if (explorerTokens.length === 0) {
      const tokenAddresses = await this.indexer.fetchTokenHoldings(addr);
      for (const tokenAddr of tokenAddresses) {
        const token = tryNormalizeAddress(tokenAddr);
        if (!token || !this.provider.isConfigured()) continue;
        const key = token.toLowerCase();
        if (seen.has(key)) continue;
        try {
          const [meta, raw] = await Promise.all([
            this.provider.getToken(token),
            this.provider.getTokenBalance(token, addr),
          ]);
          if (!meta) continue;
          const balance = Number(formatUnits(raw, meta.decimals));
          if (balance <= 0) continue;
          seen.add(key);
          balances.push({
            assetId: meta.address,
            symbol: meta.symbol,
            balance,
            locked: 0,
            priceUsd: null,
            valueUsd: null,
            image: meta.image ?? null,
          });
        } catch {
          // skip token
        }
      }
    }

    balances.sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0) || b.balance - a.balance);
    return { address: addr, balances };
  }

  async getTransactions(address: string, page = 0, size = 50): Promise<WalletTx[]> {
    const addr = tryNormalizeAddress(address);
    if (!addr) throw new Error("Invalid wallet address");

    const limit = Math.min(Math.max(size * (page + 1), size), 200);
    const transfers = await fetchExplorerTokenTransfers(addr, limit);
    const slice = transfers.slice(page * size, page * size + size);

    if (slice.length === 0) {
      return this.indexer.fetchWalletTransactions(address, page, size);
    }

    const me = addr.toLowerCase();
    return slice.map((t) => {
      const inbound = t.to.toLowerCase() === me;
      return {
        hash: t.hash,
        createdAt: new Date(t.timestamp).toISOString(),
        from: t.from,
        to: t.to,
        type: "transfer",
        assetId: tryNormalizeAddress(t.tokenAddress) ?? t.tokenAddress,
        quantity: t.quantity,
        usdVolume:
          t.priceUsd != null && t.priceUsd > 0 ? t.quantity * t.priceUsd : null,
        raw: {
          direction: inbound ? "in" : "out",
          symbol: t.tokenSymbol,
          name: t.tokenName,
        },
      };
    });
  }

  async getPnl(address: string): Promise<{
    address: string;
    realizedPnlUsd: number;
    chart: { time: number; value: number }[];
    valueChart: { time: number; value: number }[];
    tokens: WalletTokenPnl[];
    txCount: number;
    note?: string;
  }> {
    const addr = tryNormalizeAddress(address);
    if (!addr) throw new Error("Invalid wallet address");
    const me = addr.toLowerCase();

    const [balances, coinPrice, nestTrades, transfers] = await Promise.all([
      this.getBalances(addr).then((r) => r.balances),
      fetchExplorerCoinPrice(),
      this.fetchNestWalletTrades(addr, 300),
      fetchExplorerTokenTransfers(addr, 400),
    ]);
    const balById = new Map(balances.map((b) => [b.assetId.toLowerCase(), b]));
    const ethUsd = coinPrice && coinPrice > 0 ? coinPrice : null;
    const weth = (env.WRAPPED_NATIVE_ADDRESS ?? "").toLowerCase();

    type Acc = PnlAcc;
    const byToken = new Map<string, Acc>();
    let incompleteInventory = false;

    const ensure = (key: string, symbol: string, assetId: string): Acc => {
      let acc = byToken.get(key);
      if (!acc) {
        acc = {
          symbol,
          assetId,
          image: null,
          totalBoughtQty: 0,
          totalBoughtUsd: 0,
          totalSoldQty: 0,
          totalSoldUsd: 0,
          realizedPnl: 0,
          position: 0,
          trades: [],
        };
        byToken.set(key, acc);
      }
      return acc;
    };

    const applyTrade = (
      acc: Acc,
      side: "buy" | "sell",
      qty: number,
      usd: number,
      date: string,
      counter: string,
      txHash: string
    ) => {
      if (!(qty > 0) || !Number.isFinite(qty) || !(usd > 0) || !Number.isFinite(usd)) {
        if (side === "sell") {
          acc.position = 0;
          incompleteInventory = true;
        }
        return;
      }
      if (side === "buy") {
        acc.totalBoughtQty += qty;
        acc.totalBoughtUsd += usd;
        acc.position += qty;
      } else {
        const avg =
          acc.totalBoughtQty > 0 ? acc.totalBoughtUsd / acc.totalBoughtQty : 0;
        acc.totalSoldQty += qty;
        acc.totalSoldUsd += usd;
        // Realize only on tracked inventory: the covered slice earns its
        // pro-rata proceeds minus basis; the uncovered excess (tokens the
        // ledger never saw bought) contributes zero, exactly like a sell
        // with no prior buys. Pre-history whales stop minting phantom
        // leaderboard profit from unseen basis.
        const covered = Math.min(qty, acc.position);
        if (avg > 0 && covered > 0) {
          acc.realizedPnl += (usd * covered) / qty - covered * avg;
        }
        acc.position = Math.max(0, acc.position - qty);
      }
      acc.trades.push({
        date,
        side,
        qty,
        usdValue: usd,
        counterToken: counter,
        txHash,
      });
    };

    // --- Path A: Nest-indexed DEX swaps (when wallet appears as sender/recipient)
    const nestOrdered = [...nestTrades].sort((a, b) =>
      a.block != null && b.block != null && a.logIndex != null && b.logIndex != null
        ? a.block - b.block || a.logIndex - b.logIndex : a.ts - b.ts);
    for (const t of nestOrdered) {
      const token = tryNormalizeAddress(t.base.address);
      if (!token) continue;
      const qty = Math.abs(Number(t.baseAmount) || 0);
      const qAmt = Math.abs(Number(t.quoteAmount) || 0);
      const qAddr = (t.quote.address || "").toLowerCase();
      const qSym = (t.quote.symbol || "").toLowerCase();
      let usd = 0;
      if (weth && qAddr === weth && ethUsd) usd = qAmt * ethUsd;
      else if (STABLE_SYMBOLS.has(qSym)) usd = qAmt;
      if (!(qty > 0) || !Number.isFinite(qty) || !(usd > 0) || !Number.isFinite(usd)) {
        const prior = byToken.get(token.toLowerCase());
        if (t.side === "sell" && prior) {
          prior.position = 0;
          incompleteInventory = true;
        }
        continue;
      }
      const acc = ensure(token.toLowerCase(), t.base.symbol, getAddress(token));
      applyTrade(
        acc,
        t.side,
        qty,
        usd,
        new Date(t.ts * 1000).toISOString(),
        t.quote.symbol || "—",
        t.txHash
      );
    }

    // --- Path B: Blockscout transfers (Nest often has 0 wallet swaps)
    // Prefer WETH/stable same-tx counter-leg; otherwise Gecko daily OHLCV.
    // Never mark history to live spot — that zeroes unrealized PnL.
    if (byToken.size === 0 && transfers.length > 0) {
      // Price both sources first, then apply them together in time order. Doing
      // every paired trade before candle-priced transfers can reuse inventory
      // already disposed of between two paired trades.
      const recovered: Parameters<typeof applyTrade>[] = [];
      const collectTrade = (...trade: Parameters<typeof applyTrade>) => { recovered.push(trade); };
      const usedTx = this.applyTransferPairTrades({
        me,
        transfers,
        ethUsd,
        weth,
        balById,
        ensure,
        applyTrade: collectTrade,
      });
      await this.applyHistoricalTransferTrades({
        me,
        transfers,
        weth,
        usedTx,
        balById,
        ensure,
        applyTrade: collectTrade,
      });
      const represented = new Set(recovered.map(([acc, , , , , , hash]) =>
        `${hash.toLowerCase()}|${acc.assetId.toLowerCase()}`));
      for (const transfer of transfers) {
        const key = tryNormalizeAddress(transfer.tokenAddress)?.toLowerCase();
        const acc = key ? byToken.get(key) : undefined;
        if (!acc || transfer.from.toLowerCase() !== me || transfer.to.toLowerCase() === me ||
            represented.has(`${transfer.hash.toLowerCase()}|${key}`)) continue;
        // A zero-value transfer moved nothing. Standard ERC-20s let ANYONE
        // emit transferFrom(wallet, x, 0) with no allowance (address
        // poisoning), so counting it would let a stranger retire this
        // wallet's inventory.
        if (!(transfer.quantity > 0)) continue;
        // An outgoing token movement with no usable historical valuation must
        // retire covered inventory even when it was a gift rather than a swap.
        collectTrade(acc, "sell", transfer.quantity, 0,
          new Date(transfer.timestamp).toISOString(), "unpriced", transfer.hash);
      }
      const order = new Map<string, ExplorerTokenTransfer>();
      for (const transfer of transfers) {
        const key = `${transfer.hash.toLowerCase()}|${transfer.tokenAddress.toLowerCase()}`;
        const prior = order.get(key);
        if (!prior || (transfer.logIndex != null && (prior.logIndex == null || transfer.logIndex < prior.logIndex))) order.set(key, transfer);
      }
      const position = (trade: Parameters<typeof applyTrade>) => order.get(`${trade[6].toLowerCase()}|${trade[0].assetId.toLowerCase()}`);
      recovered.sort((a, b) => {
        const left = position(a), right = position(b);
        return left?.blockNumber != null && right?.blockNumber != null && left.logIndex != null && right.logIndex != null
          ? left.blockNumber - right.blockNumber || left.logIndex - right.logIndex
          : Date.parse(a[4]) - Date.parse(b[4]);
      });
      const groups = new Map<string, Parameters<typeof applyTrade>[]>();
      const groupKey = (trade: Parameters<typeof applyTrade>) => `${trade[0].assetId.toLowerCase()}|${trade[4]}`;
      for (const trade of recovered) {
        const key = groupKey(trade);
        groups.set(key, [...(groups.get(key) ?? []), trade]);
      }
      const ambiguous = new Set([...groups].filter(([, events]) => events.length > 1 &&
        events.some((event) => event[1] === "sell") && events.some((event) => {
          const source = position(event);
          return source?.blockNumber == null || source.logIndex == null;
        })).map(([key]) => key));
      for (const trade of recovered) {
        // Older DTOs lack chain position. Never choose a profitable ordering
        // for tied buys/disposals: withhold those sells and retire inventory
        // after every group event, before later priced trades can reuse it.
        const uncertain = ambiguous.has(groupKey(trade));
        if (uncertain && trade[1] === "sell") { trade[0].position = 0; incompleteInventory = true; continue; }
        applyTrade(...trade);
        if (uncertain) { trade[0].position = 0; incompleteInventory = true; }
      }
    }

    const tokens: WalletTokenPnl[] = [];
    for (const [key, acc] of byToken) {
      if (acc.trades.length === 0) continue;
      const bal = balById.get(key);
      if (bal) {
        acc.symbol = bal.symbol || acc.symbol;
        acc.image = bal.image ?? null;
      }
      const avgCostPerToken =
        acc.totalBoughtQty > 0 && acc.totalBoughtUsd > 0
          ? acc.totalBoughtUsd / acc.totalBoughtQty
          : 0;
      tokens.push({
        symbol: acc.symbol,
        assetId: acc.assetId,
        image: acc.image,
        totalBoughtQty: acc.totalBoughtQty,
        totalBoughtUsd: acc.totalBoughtUsd,
        totalSoldQty: acc.totalSoldQty,
        totalSoldUsd: acc.totalSoldUsd,
        avgCostPerToken,
        realizedPnl: acc.realizedPnl,
        tradeCount: acc.trades.length,
        trades: acc.trades.slice(-40).reverse(),
      });
    }

    tokens.sort(
      (a, b) =>
        Math.abs(b.realizedPnl) + b.totalBoughtUsd -
        (Math.abs(a.realizedPnl) + a.totalBoughtUsd)
    );

    const realizedPnlUsd = tokens.reduce((s, t) => s + t.realizedPnl, 0);

    // Wallet value history: mark reconstructed inventory at candle prices
    const allTrades = tokens
      .flatMap((t) =>
        t.trades.map((tr) => ({
          ...tr,
          assetId: t.assetId.toLowerCase(),
          ts: Date.parse(tr.date) / 1000,
        }))
      )
      .sort((a, b) => a.ts - b.ts);

    const assetKeys = [
      ...new Set(allTrades.map((t) => t.assetId).filter(Boolean)),
    ];
    const spotByToken = new Map(
      assetKeys.map((k) => [k, balById.get(k)?.priceUsd] as const)
    );
    const ohlcv = await fetchNestLocalCandleCloses(assetKeys, spotByToken);
    const inventory = new Map<string, number>();
    const dayValue = new Map<string, number>();

    const markPortfolio = (tsSec: number): number => {
      let total = 0;
      for (const [assetId, qty] of inventory) {
        if (!(qty > 0)) continue;
        const px =
          priceFromOhlcv(ohlcv.get(assetId), tsSec * 1000) ??
          balById.get(assetId)?.priceUsd ??
          null;
        if (px != null && px > 0) {
          const v = qty * px;
          if (v > 0 && v < MAX_POSITION_USD) total += v;
        }
      }
      return total;
    };

    const nextDay = (iso: string): string => {
      const d = new Date(`${iso}T12:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString().slice(0, 10);
    };
    const dayEndTs = (iso: string): number =>
      Math.floor(Date.parse(`${iso}T23:59:59.000Z`) / 1000);

    let lastDay: string | null = null;
    for (const tr of allTrades) {
      const day = new Date(tr.ts * 1000).toISOString().slice(0, 10);
      // Carry-forward marks for quiet days so 7d/30d/1y frames aren't sparse
      if (lastDay) {
        let cursor = nextDay(lastDay);
        let guard = 0;
        while (cursor < day && guard++ < 400) {
          dayValue.set(cursor, markPortfolio(dayEndTs(cursor)));
          cursor = nextDay(cursor);
        }
      }
      const prev = inventory.get(tr.assetId) ?? 0;
      inventory.set(
        tr.assetId,
        tr.side === "buy" ? prev + tr.qty : Math.max(0, prev - tr.qty)
      );
      dayValue.set(day, markPortfolio(tr.ts));
      lastDay = day;
    }

    const liveValue = balances.reduce((s, b) => s + (b.valueUsd ?? 0), 0);
    const today = new Date().toISOString().slice(0, 10);
    if (lastDay) {
      let cursor = nextDay(lastDay);
      let guard = 0;
      while (cursor < today && guard++ < 400) {
        dayValue.set(cursor, markPortfolio(dayEndTs(cursor)));
        cursor = nextDay(cursor);
      }
    }
    if (liveValue > 0) dayValue.set(today, liveValue);

    // Dense hourly marks for the last ~2 days (1D timeframe)
    const hourlyCutoff = Math.floor(Date.now() / 1000) - 2 * 86_400;
    const hourTicks = new Set<number>();
    for (const series of ohlcv.values()) {
      for (const c of series) {
        if (c.t >= hourlyCutoff) hourTicks.add(c.t);
      }
    }
    // Replay inventory to each hour tick chronologically
    if (hourTicks.size > 0 && allTrades.length > 0) {
      const invH = new Map<string, number>();
      let ti = 0;
      const hours = [...hourTicks].sort((a, b) => a - b);
      const hourValue: { time: number; value: number }[] = [];
      for (const ht of hours) {
        while (ti < allTrades.length && allTrades[ti]!.ts <= ht) {
          const tr = allTrades[ti]!;
          const prev = invH.get(tr.assetId) ?? 0;
          invH.set(
            tr.assetId,
            tr.side === "buy" ? prev + tr.qty : Math.max(0, prev - tr.qty)
          );
          ti++;
        }
        let total = 0;
        for (const [assetId, qty] of invH) {
          if (!(qty > 0)) continue;
          const px =
            priceFromOhlcv(ohlcv.get(assetId), ht * 1000) ??
            balById.get(assetId)?.priceUsd ??
            null;
          if (px != null && px > 0) {
            const v = qty * px;
            if (v > 0 && v < MAX_POSITION_USD) total += v;
          }
        }
        if (total > 0) hourValue.push({ time: ht, value: total });
      }

      const valueChartDaily = [...dayValue.entries()]
        .filter(([, v]) => Number.isFinite(v) && v >= 0)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, value]) => ({
          time: Math.floor(Date.parse(`${date}T12:00:00.000Z`) / 1000),
          value,
        }));

      // Merge: prefer hourly inside last 2d, daily before that; pin live today
      const merged = new Map<number, number>();
      for (const p of valueChartDaily) merged.set(p.time, p.value);
      for (const p of hourValue) merged.set(p.time, p.value);
      if (liveValue > 0) {
        merged.set(Math.floor(Date.now() / 1000), liveValue);
      }

      const valueChart = [...merged.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([time, value]) => ({ time, value }))
        .slice(-900);

      return {
        address: addr,
        realizedPnlUsd,
        chart: valueChart,
        valueChart,
        tokens: tokens.slice(0, 80),
        txCount: Math.max(nestTrades.length, transfers.length),
        note:
          incompleteInventory
            ? "PnL is incomplete: unpriced sells retired tracked inventory."
            : tokens.length === 0
            ? "No priced trade history found for PnL yet."
            : nestTrades.length > 0
              ? "PnL from Nest DEX swaps (WETH × ETH price)."
              : "PnL from transfer history priced with Nest candles.",
      };
    }

    const valueChart = [...dayValue.entries()]
      .filter(([, v]) => Number.isFinite(v) && v >= 0)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, value]) => ({
        time: Math.floor(Date.parse(`${date}T12:00:00.000Z`) / 1000),
        value,
      }))
      .slice(-400);

    return {
      address: addr,
      realizedPnlUsd,
      chart: valueChart,
      valueChart,
      tokens: tokens.slice(0, 80),
      txCount: Math.max(nestTrades.length, transfers.length),
      note:
        incompleteInventory
            ? "PnL is incomplete: unpriced sells retired tracked inventory."
            : tokens.length === 0
          ? "No priced trade history found for PnL yet."
          : nestTrades.length > 0
            ? "PnL from Nest DEX swaps (WETH × ETH price)."
            : "PnL from transfer history priced with Nest candles.",
    };
  }

  /**
   * Reconstruct buy/sell USD from Blockscout ERC-20 transfers by pairing
   * meme legs with WETH/stable legs in the same tx. Never marks history
   * to live spot (that zeroes unrealized PnL).
   * @returns tx hashes that were priced via a quote counter-leg
   */
  private applyTransferPairTrades(args: {
    me: string;
    transfers: ExplorerTokenTransfer[];
    ethUsd: number | null;
    weth: string;
    balById: Map<string, WalletBalanceEntry>;
    ensure: (key: string, symbol: string, assetId: string) => PnlAcc;
    applyTrade: (
      acc: PnlAcc,
      side: "buy" | "sell",
      qty: number,
      usd: number,
      date: string,
      counter: string,
      txHash: string
    ) => void;
  }): Set<string> {
    const { me, transfers, ethUsd, weth, balById, ensure, applyTrade } = args;
    const usedTx = new Set<string>();

    const isQuote = (tokenKey: string, symbol: string | null): boolean => {
      if (weth && tokenKey === weth) return true;
      const sym = (symbol ?? "").toLowerCase();
      if (STABLE_SYMBOLS.has(sym)) return true;
      // Address env may be unset on the Next side — still treat wrapped native
      return sym === "weth" || sym === "weth.e" || sym === "eth";
    };

    const quoteUsd = (
      tokenKey: string,
      symbol: string | null,
      qty: number
    ): number => {
      if (!(qty > 0)) return 0;
      const sym = (symbol ?? "").toLowerCase();
      if (STABLE_SYMBOLS.has(sym)) return qty;
      if (
        ethUsd &&
        ((weth && tokenKey === weth) ||
          sym === "weth" ||
          sym === "weth.e" ||
          sym === "eth")
      ) {
        return qty * ethUsd;
      }
      return 0;
    };

    type Leg = {
      key: string;
      symbol: string;
      qty: number; // signed: +in / -out for wallet
      abs: number;
    };

    const byTx = new Map<string, ExplorerTokenTransfer[]>();
    for (const t of transfers) {
      if (!t.hash) continue;
      const list = byTx.get(t.hash) ?? [];
      list.push(t);
      byTx.set(t.hash, list);
    }

    const txs = [...byTx.entries()].sort((a, b) => {
      const ta = a[1][0]?.timestamp ?? 0;
      const tb = b[1][0]?.timestamp ?? 0;
      return ta - tb;
    });

    for (const [hash, legs] of txs) {
      const net = new Map<string, Leg>();
      let ts = legs[0]?.timestamp ?? Date.now();
      for (const t of legs) {
        const token = tryNormalizeAddress(t.tokenAddress);
        if (!token || !(t.quantity > 0)) continue;
        const key = token.toLowerCase();
        const inbound = t.to.toLowerCase() === me;
        const outbound = t.from.toLowerCase() === me;
        if (!inbound && !outbound) continue;
        if (inbound && outbound) continue;
        const signed = inbound ? t.quantity : -t.quantity;
        const prev = net.get(key);
        if (prev) {
          prev.qty += signed;
          prev.abs = Math.abs(prev.qty);
        } else {
          net.set(key, {
            key,
            symbol: t.tokenSymbol || token.slice(0, 8),
            qty: signed,
            abs: Math.abs(signed),
          });
        }
        if (t.timestamp) ts = t.timestamp;
      }

      const quoteIns: Leg[] = [];
      const quoteOuts: Leg[] = [];
      const baseIns: Leg[] = [];
      const baseOuts: Leg[] = [];
      for (const leg of net.values()) {
        if (Math.abs(leg.qty) < 1e-18) continue;
        const q = isQuote(leg.key, leg.symbol);
        if (q) {
          if (leg.qty > 0) quoteIns.push(leg);
          else quoteOuts.push(leg);
        } else if (leg.qty > 0) baseIns.push(leg);
        else baseOuts.push(leg);
      }

      const date = new Date(ts).toISOString();

      // BUY: paid quote, received base
      if (baseIns.length === 1 && quoteOuts.length >= 1 && baseOuts.length === 0) {
        const base = baseIns[0]!;
        let usd = 0;
        let counter = "—";
        for (const q of quoteOuts) {
          const u = quoteUsd(q.key, q.symbol, q.abs);
          if (u > usd) {
            usd = u;
            counter = q.symbol;
          }
        }
        if (usd > 0) {
          const acc = ensure(base.key, base.symbol, getAddress(base.key));
          const bal = balById.get(base.key);
          if (bal) acc.symbol = bal.symbol || acc.symbol;
          applyTrade(acc, "buy", base.abs, usd, date, counter, hash);
          usedTx.add(hash.toLowerCase());
        }
        continue;
      }

      // SELL: sent base, received quote
      if (baseOuts.length === 1 && quoteIns.length >= 1 && baseIns.length === 0) {
        const base = baseOuts[0]!;
        let usd = 0;
        let counter = "—";
        for (const q of quoteIns) {
          const u = quoteUsd(q.key, q.symbol, q.abs);
          if (u > usd) {
            usd = u;
            counter = q.symbol;
          }
        }
        if (usd > 0) {
          const acc = ensure(base.key, base.symbol, getAddress(base.key));
          const bal = balById.get(base.key);
          if (bal) acc.symbol = bal.symbol || acc.symbol;
          applyTrade(acc, "sell", base.abs, usd, date, counter, hash);
          usedTx.add(hash.toLowerCase());
        }
        continue;
      }
    }
    return usedTx;
  }

  /** Price unpaired transfers with Nest local / Gecko OHLCV (never live spot). */
  private async applyHistoricalTransferTrades(args: {
    me: string;
    transfers: ExplorerTokenTransfer[];
    weth: string;
    usedTx: Set<string>;
    balById: Map<string, WalletBalanceEntry>;
    ensure: (key: string, symbol: string, assetId: string) => PnlAcc;
    applyTrade: (
      acc: PnlAcc,
      side: "buy" | "sell",
      qty: number,
      usd: number,
      date: string,
      counter: string,
      txHash: string
    ) => void;
  }): Promise<void> {
    const { me, transfers, weth, usedTx, balById, ensure, applyTrade } = args;

    const isQuoteSym = (symbol: string | null, key: string) => {
      const sym = (symbol ?? "").toLowerCase();
      if (STABLE_SYMBOLS.has(sym)) return true;
      if (weth && key === weth) return true;
      return sym === "weth" || sym === "weth.e";
    };

    // Prefer tokens currently held (esp. high-value), then frequent transfer tokens
    const counts = new Map<string, number>();
    for (const t of transfers) {
      const key = tryNormalizeAddress(t.tokenAddress)?.toLowerCase();
      if (!key || isQuoteSym(t.tokenSymbol, key)) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const held = [...balById.entries()]
      .filter(([k, b]) => k !== "native" && (b.valueUsd ?? 0) >= 5)
      .sort((a, b) => (b[1].valueUsd ?? 0) - (a[1].valueUsd ?? 0))
      .map(([k]) => k);
    const byCount = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);
    const want = [...new Set([...held, ...byCount])].slice(0, 12);
    if (want.length === 0) return;

    const spotByToken = new Map<string, number | null | undefined>(
      want.map((k) => [k, balById.get(k)?.priceUsd])
    );
    // Resolved server-side via the Nest API (backend owns the DB).
    let ohlcv = await fetchNestLocalCandleCloses(want, spotByToken);
    if (ohlcv.size === 0) {
      ohlcv = await fetchGeckoTerminalOhlcv(want.slice(0, 6), { limitDays: 90 });
    }
    if (ohlcv.size === 0) {
      console.warn("[WalletService] no candle history for PnL");
      return;
    }

    const ordered = [...transfers].sort((a, b) => a.timestamp - b.timestamp);
    for (const t of ordered) {
      if (!t.hash || usedTx.has(t.hash.toLowerCase())) continue;
      const token = tryNormalizeAddress(t.tokenAddress);
      if (!token || !(t.quantity > 0)) continue;
      const key = token.toLowerCase();
      if (isQuoteSym(t.tokenSymbol, key)) continue;
      const inbound = t.to.toLowerCase() === me;
      const outbound = t.from.toLowerCase() === me;
      if (!inbound && !outbound) continue;
      if (inbound && outbound) continue;

      const price = priceFromOhlcv(ohlcv.get(key), t.timestamp);
      if (price == null || !(price > 0)) continue;
      const usd = t.quantity * price;
      if (!(usd > 0) || usd > MAX_POSITION_USD) continue;

      const acc = ensure(
        key,
        t.tokenSymbol || token.slice(0, 8),
        getAddress(token)
      );
      const bal = balById.get(key);
      if (bal) acc.symbol = bal.symbol || acc.symbol;
      applyTrade(
        acc,
        inbound ? "buy" : "sell",
        t.quantity,
        usd,
        new Date(t.timestamp).toISOString(),
        "ohlcv",
        t.hash
      );
    }
  }

  private async fetchNestWalletTrades(
    address: string,
    limit: number
  ): Promise<NestTradeDto[]> {
    const nestBase = (env.NEST_API_URL ?? "").replace(/\/$/, "");
    if (!nestBase) return [];
    try {
      const res = await fetch(
        `${nestBase}/wallets/${encodeURIComponent(address.toLowerCase())}/trades?limit=${limit}`,
        { headers: nestApiHeaders(), signal: AbortSignal.timeout(2_500) }
      );
      if (!res.ok) return [];
      const data = (await res.json()) as NestTradeDto[] | { value?: NestTradeDto[] };
      if (Array.isArray(data)) return data;
      if (Array.isArray(data?.value)) return data.value;
      return [];
    } catch {
      return [];
    }
  }

}
