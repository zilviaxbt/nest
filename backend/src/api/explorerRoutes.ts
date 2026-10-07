import express, { type Request, type Response, type NextFunction, type Router } from "express";

import type { ILogger } from "../interfaces";
import type { NftLeaderboardSort } from "../database/repositories/explorer";
import { ExplorerService, NFT_MARKET_WINDOWS } from "../services/ExplorerService";
import type { AddressBackfiller } from "../indexers/core/AddressBackfiller";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

function limitOf(req: Request, fallback: number, max: number): number {
  const raw = Number.parseInt(String(req.query.limit ?? ""), 10);
  if (Number.isNaN(raw) || raw <= 0) return fallback;
  return Math.min(raw, max);
}

function cursorOf(req: Request): number | undefined {
  const raw = Number.parseInt(String(req.query.cursor ?? ""), 10);
  return Number.isNaN(raw) || raw < 0 ? undefined : raw;
}

/**
 * Transaction/transfer cursor: the legacy bare block number OR the opaque composite
 * `"<block>:<index>"` listings hand out as `nextCursor` (txIndex or logIndex).
 * Anything else reads as "no cursor" (first page) — same permissiveness as
 * {@link cursorOf}, and the service re-validates the parse.
 */
const TRANSFER_CURSOR_RE = /^\d{1,15}(?::\d{1,9})?$/;
function transferCursorOf(req: Request): string | undefined {
  const raw = String(req.query.cursor ?? "").trim();
  return TRANSFER_CURSOR_RE.test(raw) ? raw : undefined;
}

function wrap(fn: (req: Request, res: Response) => unknown) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

/**
 * Builds the `/api/explorer` router. Input is strictly validated (regex for
 * hashes/addresses, bounded limits, numeric cursors, allowlisted directions) and
 * internal errors are never leaked to clients.
 */
export function createExplorerRouter(
  service: ExplorerService,
  logger: ILogger,
  addressBackfiller?: AddressBackfiller,
): Router {
  const r = express.Router();
  const log = logger.child("explorer-api");

  r.get("/health", wrap(async (_req, res) => res.json(await service.health())));
  r.get("/overview", wrap(async (_req, res) => res.json(await service.overview())));

  r.get("/blocks", wrap(async (req, res) => {
    res.json(await service.listBlocks(limitOf(req, 25, 100), cursorOf(req)));
  }));

  r.get("/blocks/:id", wrap(async (req, res) => {
    const id = String(req.params.id);
    if (!HASH_RE.test(id) && !/^\d+$/.test(id)) return res.status(400).json({ error: "invalid block id" });
    const block = await service.getBlock(id);
    if (!block) return res.status(404).json({ error: "block not found" });
    return res.json(block);
  }));

  r.get("/transactions", wrap(async (req, res) => {
    res.json(await service.listTransactions(limitOf(req, 25, 100), transferCursorOf(req)));
  }));

  r.get("/transactions/:hash", wrap(async (req, res) => {
    const hash = String(req.params.hash);
    if (!HASH_RE.test(hash)) return res.status(400).json({ error: "invalid tx hash" });
    const tx = await service.getTransaction(hash);
    if (!tx) return res.status(404).json({ error: "transaction not found" });
    return res.json(tx);
  }));

  const requireAddress = (req: Request, res: Response): string | null => {
    const a = String(req.params.address);
    if (!ADDRESS_RE.test(a)) {
      res.status(400).json({ error: "invalid address" });
      return null;
    }
    return a.toLowerCase();
  };

  r.get("/addresses/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const detail = await service.getAddress(a);
    const backfill = addressBackfiller ? await addressBackfiller.getStatus(a) : undefined;
    res.json(backfill ? { ...detail, backfill } : detail);
  }));

  r.post("/addresses/:address/backfill", express.json({ limit: "1kb" }), wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    if (!addressBackfiller) {
      res.status(409).json({ error: "address backfill is not enabled in this deployment" });
      return;
    }
    const detail = await service.getAddress(a);
    if (detail.transactionCount > 0 || detail.firstSeenTs) {
      res.json({ backfill: await addressBackfiller.getStatus(a), skipped: true });
      return;
    }
    const backfill = await addressBackfiller.enqueue(a);
    res.json({ backfill });
  }));

  r.get("/addresses/:address/backfill", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    if (!addressBackfiller) {
      res.status(409).json({ error: "address backfill is not enabled in this deployment" });
      return;
    }
    res.json({ backfill: await addressBackfiller.getStatus(a) });
  }));

  r.get("/addresses/:address/transactions", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const dir = String(req.query.direction ?? "all");
    const direction = dir === "from" || dir === "to" ? dir : "all";
    res.json(await service.addressTransactions(a, direction, limitOf(req, 25, 100), transferCursorOf(req)));
  }));

  r.get("/addresses/:address/transfers", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.addressTransfers(a, limitOf(req, 25, 100), transferCursorOf(req)));
  }));

  r.get("/addresses/:address/counterparties", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.addressCounterparties(a, limitOf(req, 25, 100)));
  }));

  r.get("/addresses/:address/tokens", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.addressTokens(a, limitOf(req, 50, 200)));
  }));

  // Wallet NFT gallery, newest-acquired first: { items: NftItem[], total }.
  // limit/offset paging (the DTO carries a total, unlike the cursor lists).
  // With EXPLORER_NFT_ENABLED off this serves an empty list (kill switch).
  r.get("/addresses/:address/nfts", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const rawOffset = Number.parseInt(String(req.query.offset ?? ""), 10);
    const offset = Number.isNaN(rawOffset) || rawOffset < 0 ? 0 : Math.min(rawOffset, 10_000);
    res.json(await service.addressNfts(a, limitOf(req, 24, 100), offset));
  }));

  // Per-collection rollup (held counts + 24h floors) for the Nestfolio
  // dashboard: { holdings: [...] }. Kill switch serves an empty list.
  r.get("/addresses/:address/nft-holdings", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.nftHoldingsSummary(a));
  }));

  r.get("/addresses/:address/graph", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const dir = String(req.query.direction ?? "all");
    const direction = dir === "in" || dir === "out" ? dir : "all";
    res.json(
      await service.addressGraph(a, {
        direction,
        maxNodes: limitOf(req, 40, 150),
        minInteractions: Math.max(0, Number.parseInt(String(req.query.minInteractions ?? "0"), 10) || 0),
      }),
    );
  }));

  // Static path registered BEFORE /tokens/:address — Express would otherwise
  // capture "holder-counts" as an address param and 400 it.
  r.get("/tokens/holder-counts", wrap(async (req, res) => {
    const raw = String(req.query.addresses ?? "");
    const addrs = raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^0x[a-f0-9]{40}$/.test(s))
      .slice(0, 30);
    res.json({ counts: await service.holderCounts(addrs) });
  }));

  r.get("/tokens/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const token = await service.getToken(a);
    if (!token) return res.status(404).json({ error: "token not found" });
    return res.json(token);
  }));

  // Composite (block:logIndex) cursor accepted alongside the legacy bare block
  // number; responses carry both `cursor` (legacy) and `nextCursor` (composite).
  r.get("/tokens/:address/transfers", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.tokenTransfers(a, limitOf(req, 25, 100), transferCursorOf(req)));
  }));

  r.get("/tokens/:address/holders", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.tokenHolders(a, limitOf(req, 50, 200)));
  }));

  r.get("/tokens/:address/holder-graph", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.tokenHolderGraph(a, { maxNodes: limitOf(req, 40, 150) }));
  }));

  // Bubble map: top holders + inter-holder funding/transfer edges. Populated only
  // when full-block ingestion (EXPLORER_CORE_INDEXER_ENABLED) is running.
  r.get("/tokens/:address/bubble-map", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.tokenBubbleMap(a, { maxNodes: limitOf(req, 60, 150) }));
  }));

  // ERC-721 collection overview (holder/token/transfer counts + name/symbol).
  r.get("/nft-collections/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const c = await service.nftCollection(a);
    if (!c) return res.status(404).json({ error: "nft collection not found" });
    return res.json(c);
  }));

  // Same composite-cursor idiom as /tokens/:address/transfers.
  r.get("/nft-collections/:address/transfers", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.nftCollectionTransfers(a, limitOf(req, 25, 100), transferCursorOf(req)));
  }));

  r.get("/contracts/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const c = await service.getContract(a);
    if (!c) return res.status(404).json({ error: "contract not found" });
    return res.json(c);
  }));

  r.get("/pools/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const p = await service.getPool(a);
    if (!p) return res.status(404).json({ error: "pool not found" });
    return res.json(p);
  }));

  r.get("/node/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    res.json(await service.node(a));
  }));

  // ------------------------------ NFT market ------------------------------
  // Stage A endpoints, gated on EXPLORER_NFT_MARKET_ENABLED via the service:
  // the leaderboard serves { enabled:false, items:[] } and the detail/tape 404
  // when the flag is off. Sort keys and windows are strict whitelists.

  const NFT_SORTS = new Set<NftLeaderboardSort>([
    "sale_count", "unique_buyers", "volume_native", "median_native", "floor_native", "wash_score",
  ]);
  const NFT_WINDOW_ALIASES: Record<string, number> = {
    "1h": 3600,
    "24h": 86400,
    "7d": 604800,
    "30d": 2592000,
  };
  const windowOf = (req: Request): number | null => {
    const raw = String(req.query.window ?? "86400").trim();
    const windowSec = NFT_WINDOW_ALIASES[raw] ?? Number.parseInt(raw, 10);
    return NFT_MARKET_WINDOWS.has(windowSec) ? windowSec : null;
  };
  const SALE_CURSOR_RE = /^\d{1,15}:\d{1,9}:\d{1,9}$/;

  r.get("/nft/collections", wrap(async (req, res) => {
    const windowSec = windowOf(req);
    if (windowSec === null) return res.status(400).json({ error: "invalid window" });
    // DEFAULT sort is unique_buyers — people, not volume (wash-resistant).
    const sort = String(req.query.sort ?? "unique_buyers") as NftLeaderboardSort;
    if (!NFT_SORTS.has(sort)) return res.status(400).json({ error: "invalid sort" });
    return res.json(
      await service.nftMarketCollections({
        windowSec,
        sort,
        limit: limitOf(req, 50, 200),
        all: String(req.query.all ?? "") === "1",
      }),
    );
  }));

  r.get("/nft/collections/:address", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const detail = await service.nftMarketCollection(a);
    if (!detail) return res.status(404).json({ error: "nft collection not found" });
    return res.json(detail);
  }));

  // Normalized sales tape, cursor-paged by the composite "block:log:fill".
  // Live feed: the newest sales across every collection (/nft page widget).
  r.get("/nft/sales/recent", wrap(async (req, res) => {
    res.json(await service.nftMarketRecentSales(limitOf(req, 10, 50)));
  }));

  // Gallery page: id-ordered tokens with images + latest sale, offset-paged.
  r.get("/nft/collections/:address/tokens", wrap(async (req, res) => {
    const a = String(req.params.address || "").toLowerCase();
    if (!ADDRESS_RE.test(a)) return res.status(400).json({ error: "invalid address" });
    const offsetRaw = Number.parseInt(String(req.query.offset ?? "0"), 10);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.min(offsetRaw, 100_000) : 0;
    res.json(await service.nftMarketTokens(a, limitOf(req, 30, 120), offset));
  }));

  // One token's popup detail: image, owner, full sale history.
  r.get("/nft/collections/:address/tokens/:tokenId", wrap(async (req, res) => {
    const a = String(req.params.address || "").toLowerCase();
    if (!ADDRESS_RE.test(a)) return res.status(400).json({ error: "invalid address" });
    const tokenId = String(req.params.tokenId || "");
    if (!/^[0-9]{1,78}$/.test(tokenId)) return res.status(400).json({ error: "invalid token id" });
    const detail = await service.nftMarketTokenDetail(a, tokenId);
    if (!detail) return res.status(404).json({ error: "token not found" });
    res.json(detail);
  }));

  // Hero ranking: tokens by highest sale ever (honest stand-in for rarity
  // until trait metadata exists — see nftMarketTopSales).
  r.get("/nft/collections/:address/top-sales", wrap(async (req, res) => {
    const a = String(req.params.address || "").toLowerCase();
    if (!ADDRESS_RE.test(a)) return res.status(400).json({ error: "invalid address" });
    res.json(await service.nftMarketTopSales(a, limitOf(req, 15, 30)));
  }));

  r.get("/nft/collections/:address/tape", wrap(async (req, res) => {
    const a = requireAddress(req, res);
    if (!a) return;
    const raw = String(req.query.cursor ?? "").trim();
    const cursor = SALE_CURSOR_RE.test(raw) ? raw : undefined;
    res.json(await service.nftMarketTape(a, limitOf(req, 50, 200), cursor));
  }));

  r.get("/search", wrap(async (req, res) => {
    res.json(await service.search(String(req.query.q ?? ""), limitOf(req, 10, 25)));
  }));

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    log.error("Explorer request failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "internal error" });
  });

  return r;
}
