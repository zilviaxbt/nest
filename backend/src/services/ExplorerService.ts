import { Interface } from "ethers";

import type {
  IChainClient,
  ILaunchRepository,
  ILogger,
  IPairRepository,
  ITokenListingRepository,
  ITokenRepository,
} from "../interfaces";
import type {
  AddressRelationship,
  ExplorerGraphResponse,
  GraphEdge,
  GraphFilters,
  GraphNode,
  NftCollectionWindowStats,
  StoredNft1155Balance,
  StoredNftCollection,
  StoredNftSale,
  StoredNftToken,
  StoredNftTransfer,
  StoredTokenTransfer,
  Token,
} from "../types";
import type {
  IExplorerRepositories,
  NftLeaderboardSort,
  NftSaleCursor,
} from "../database/repositories/explorer";
import { META_EXPLORER_LAST_BLOCK, EXPLORER_DECODER_VERSION } from "../indexers/core/CoreIndexer";
import {
  META_NFT_COVERAGE_TS,
  META_NFT_SALES_ATTRIBUTED,
  META_NFT_SALES_TOTAL,
} from "../nft/NftStatsJob";
import { DEAD_ADDRESS, ZERO_ADDRESS } from "../indexers/core/decode";
import { imageFromRawTokenUri } from "../nft/nftImage";
import type { PriceService } from "../pricing";
import { resolveTokenLogoUri } from "../utils/logoUri";
import { SingleFlightTtlCache } from "../utils/singleFlightTtlCache";
import { BundlingAnalyzer } from "./BundlingAnalyzer";
import type { LabelService } from "./LabelService";

export interface ExplorerServiceConfig {
  readonly chainId: number;
  readonly nativeSymbol: string;
  readonly maxGraphNodes: number;
  readonly flags: Record<string, boolean>;
}

/** GET /explorer/health payload. */
export interface ExplorerHealth {
  chainId: number;
  chainHead: number | null;
  indexedBlock: number | null;
  lag: number | null;
  lastIndexedTs: number | null;
  decoderVersion: number;
  blockCount: number;
  transactionCount: number;
  flags: Record<string, boolean>;
}

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

/** Minimal ERC-721 readers (tokenURI + the name/symbol shared with ERC-20). */
const ERC721 = new Interface([
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
]);

/** ERC-1155 metadata reader (uri(id); see {@link substitute1155Id}). */
const ERC1155 = new Interface(["function uri(uint256 id) view returns (string)"]);

/** Max NFT tokenURI/uri(id) resolutions per request PER STANDARD — lazy, bounded, fail-soft. */
const NFT_METADATA_BATCH = 12;
/** Re-attempt a failed/empty tokenURI resolution after this many seconds. */
const NFT_METADATA_RETRY_SEC = 86_400;
/** Longest raw tokenURI stored (giant data: URIs are dropped, not persisted). */
const NFT_URI_MAX_LEN = 2048;

/** Wallet-gallery item — the SHARED DTO CONTRACT shape for /addresses/:a/nfts. */
export interface NftItem {
  contract: string;
  tokenId: string;
  standard: "erc721" | "erc1155";
  name: string | null;
  symbol: string | null;
  tokenUri: string | null;
  /** Display-ready URL (ipfs:// rewritten to the gateway) or null when unresolved. */
  imageUrl: string | null;
  acquiredTs: number | null;
  /** Quantity held — ERC-1155 only (fungible amounts); ERC-721 items omit it. */
  amount?: string;
}

/**
 * The ERC-1155 metadata `{id}` substitution (EIP-1155 spec): clients MUST
 * replace `{id}` in the uri(id) result with the token id as 64 lowercase hex
 * characters, zero-padded, WITHOUT a 0x prefix. Applied before any URI
 * rewriting so the substituted URL is what gets cached and displayed.
 */
export function substitute1155Id(uri: string, tokenId: string): string {
  if (!uri.includes("{id}")) return uri;
  try {
    const hex = BigInt(tokenId).toString(16).toLowerCase().padStart(64, "0");
    return uri.split("{id}").join(hex);
  } catch {
    return uri;
  }
}

/**
 * Leaderboard eligibility floor: collections under this many LIFETIME sales
 * are hidden unless the caller passes ?all=1 (design doc §7 — keeps the board
 * from being squatted by one-off wash mints).
 */
export const NFT_MARKET_MIN_LIFETIME_SALES = 25;

/** The four leaderboard windows the stats job maintains (seconds). */
export const NFT_MARKET_WINDOWS = new Set([3600, 86400, 604800, 2592000]);

/**
 * Parse a sales-tape cursor `"block:logIndex:fillIndex"` (the composite the
 * tape hands out as nextCursor). Invalid input reads as "no cursor" (first
 * page), never an error — the transfer-cursor permissiveness idiom.
 */
export function parseSaleCursor(cursor: string | undefined): NftSaleCursor | undefined {
  if (cursor === undefined) return undefined;
  const m = /^(\d+):(\d+):(\d+)$/.exec(cursor.trim());
  if (!m) return undefined;
  const block = Number(m[1]);
  const logIndex = Number(m[2]);
  const fillIndex = Number(m[3]);
  if (![block, logIndex, fillIndex].every(Number.isSafeInteger)) return undefined;
  return { block, logIndex, fillIndex };
}

/** Stored wash_reasons JSON → string[]; malformed reads as [] (fail-soft serve). */
function parseWashReasons(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Parse a transfers-list cursor: either the legacy bare block number (kept
 * working — logIndex 0 makes the tuple query behave exactly like
 * `block_number < b`) or the composite opaque `"<block>:<logIndex>"` string
 * that {@link ExplorerService.tokenTransfers} hands out as `nextCursor`.
 * Invalid input reads as "no cursor" (first page), never an error.
 */
export function parseTransferCursor(
  cursor: number | string | undefined,
): { block: number; logIndex: number } | undefined {
  if (cursor === undefined) return undefined;
  if (typeof cursor === "number") {
    return Number.isSafeInteger(cursor) && cursor >= 0 ? { block: cursor, logIndex: 0 } : undefined;
  }
  const m = /^(\d+)(?::(\d+))?$/.exec(cursor.trim());
  if (!m) return undefined;
  const block = Number(m[1]);
  const logIndex = m[2] !== undefined ? Number(m[2]) : 0;
  if (!Number.isSafeInteger(block) || !Number.isSafeInteger(logIndex)) return undefined;
  return { block, logIndex };
}

/** Same opaque tuple convention, with a transaction's within-block index. */
export function parseTransactionCursor(cursor: number | string | undefined): { block: number; txIndex: number } | undefined {
  const parsed = parseTransferCursor(cursor);
  return parsed ? { block: parsed.block, txIndex: parsed.logIndex } : undefined;
}

/**
 * Normalize a raw on-chain tokenURI into (stored tokenUri, display imageUrl):
 * ipfs:// is rewritten to the gateway (lib/token-logo.ts convention, replicated
 * server-side); http(s) passes through; other schemes are stored raw (honest
 * data) but never used as an image. imageUrl is set ONLY when the resolved URL
 * is itself an ipfs-rewritten URL or looks like an image — v1 fetches no JSON
 * metadata, so anything else renders as a placeholder in the UI.
 */
export function resolveNftUris(raw: string): { tokenUri: string | null; imageUrl: string | null } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > NFT_URI_MAX_LEN) return { tokenUri: null, imageUrl: null };
  const isIpfs = trimmed.toLowerCase().startsWith("ipfs://");
  const rewritten = resolveTokenLogoUri(trimmed);
  const tokenUri = rewritten ?? trimmed;
  const imageLooking = /\.(png|jpe?g|gif|webp|svg|avif)([?#]|$)/i.test(tokenUri);
  return { tokenUri, imageUrl: rewritten && (isIpfs || imageLooking) ? rewritten : null };
}

/**
 * Read models for Nest Explorer + Nest Maps. All data comes from the normalized
 * tables the CoreIndexer/RelationshipAggregator populate — no external explorers.
 */
export class ExplorerService {
  constructor(
    private readonly explorer: IExplorerRepositories,
    private readonly tokens: ITokenRepository,
    private readonly pairs: IPairRepository,
    private readonly launches: ILaunchRepository,
    private readonly labels: LabelService,
    private readonly client: IChainClient,
    private readonly config: ExplorerServiceConfig,
    _logger: ILogger,
    private readonly prices?: PriceService,
    /**
     * The screener's trust boundary for wallet-balance pricing (2026-09-20,
     * same law as the Nestfolio mark price): a token is priced by its
     * primary-pool SPOT, never the recursive route walk — the walk once
     * valued HOODRAT at $492 against the token page's $0.005, so
     * wallet-balances silently dropped such prices and holdings showed
     * unvalued. Unlisted tokens stay honestly unpriced.
     */
    private readonly tokenListings?: ITokenListingRepository,
  ) {}

  // Bubble maps derive top-holder balances by scanning every token_transfer for the
  // token twice (UNION ALL + GROUP BY), which is a multi-hundred-ms to multi-second
  // synchronous scan for hot tokens (e.g. ~250k transfers). Holder balances move
  // slowly, so cache each (token, maxNodes) graph briefly to collapse repeated views
  // into one compute per TTL instead of blocking the API event loop on every request.
  private readonly bubbleMapCache = new Map<string, { at: number; value: ExplorerGraphResponse }>();
  private readonly bubbleMapTtlMs = 30_000;
  private readonly bubbleMapCacheMax = 200;

  // Overview "24h" totals come from one indexed range aggregate over blocks —
  // cheap, but the overview endpoint is polled by every open dashboard tab, so
  // cache the sums briefly instead of re-aggregating a day of blocks per request.
  private overviewCountsCache: { at: number; tx24h: number | null; transfers24h: number | null } | null =
    null;
  private readonly overviewCountsTtlMs = 30_000;

  // countCounterparties is a two-direction UNION scan over address_relationships.
  // getAddress AND addressCounterparties both need it on every page view for the
  // same address, so cache it per address for a beat.
  private readonly counterpartyCountCache = new Map<string, { at: number; value: number }>();
  private readonly counterpartyCountTtlMs = 30_000;
  private readonly counterpartyCountCacheMax = 500;

  // The text branch of search() is three ILIKE '%q%' predicates over the
  // ~240k-row tokens table — a measured ~340ms parallel seq scan (no trigram
  // index exists) — and the explorer search box fires it once per keystroke.
  // Cache per normalized (query, limit) briefly so a typing pause / repeated
  // hot query costs one scan per TTL instead of one per request, mirroring the
  // dex-side AnalyticsService search cache.
  private readonly tokenSearchCache = new Map<string, { at: number; value: Token[] }>();
  private readonly tokenSearchTtlMs = 10_000;
  private readonly tokenSearchCacheMax = 500;

  // Collection name/symbol are immutable contract reads; cache them so a wallet
  // gallery page costs at most one name()+symbol() pair per NEW contract, ever.
  private readonly nftCollectionMetaCache = new Map<string, { name: string | null; symbol: string | null }>();
  private readonly nftCollectionMetaCacheMax = 500;

  // GET /explorer/health backs the status dots in EVERY page's header (polled
  // through the BFF from each open tab), and each uncached call paid an RPC
  // head lookup plus two counts. A few seconds of staleness is invisible on a
  // status badge, so the endpoint serves one build per TTL and concurrent cold
  // polls share it. Errors are not cached; overview() keeps reading live health.
  private readonly healthCache = new SingleFlightTtlCache<"health", ExplorerHealth>(1, 5000);

  /* ----------------------------- Health ----------------------------- */

  /** Indexer health for the polled status endpoint, behind {@link healthCache}. */
  public health(): Promise<ExplorerHealth> {
    return this.healthCache.get("health", () => this.liveHealth());
  }

  private async liveHealth(): Promise<ExplorerHealth> {
    const indexedBlock = (await this.explorer.meta.getNumber(META_EXPLORER_LAST_BLOCK)) ?? null;
    // Fail-fast on the chain-head lookup: this is a polled status endpoint, and the
    // RPC client retries internally (many attempts w/ backoff), so a rate-limited
    // RPC would otherwise hang /health for tens of seconds. Cap it at 2s and just
    // report chainHead:null (=> lag unknown) when the RPC is slow/throttled.
    // No initializer: try and catch both assign, so one here would be dead.
    let chainHead: number | null;
    try {
      chainHead = await Promise.race([
        this.client.getBlockNumber(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);
    } catch {
      chainHead = null;
    }
    const lag = chainHead != null && indexedBlock != null ? Math.max(0, chainHead - indexedBlock) : null;
    const [latestBlocks, blockCount, transactionCount] = await Promise.all([
      this.explorer.blocks.latest(1),
      this.explorer.blocks.count(),
      this.explorer.transactions.count(),
    ]);
    return {
      chainId: this.config.chainId,
      chainHead,
      indexedBlock,
      lag,
      lastIndexedTs: latestBlocks[0]?.ts ?? null,
      decoderVersion: EXPLORER_DECODER_VERSION,
      blockCount,
      transactionCount,
      flags: this.config.flags,
    };
  }

  /* ----------------------------- Overview ----------------------------- */

  public async overview() {
    const health = await this.liveHealth();
    const latestBlocks = (await this.explorer.blocks.latest(8)).map((b) => this.blockSummary(b));
    const latestTxs = (await this.explorer.transactions.latest(10)).map((t) => this.txSummary(t));

    // avgBlockTime converges within the latest-200 window; the 24h totals must
    // NOT come from it — 200 blocks is well under a minute of chain time on this
    // sub-second chain, so summing that window undercounts a day by orders of
    // magnitude. They come from a cached idx_blocks_ts range aggregate instead.
    const recentBlocks = await this.explorer.blocks.latest(200);
    const blockTimes: number[] = [];
    for (let i = 1; i < recentBlocks.length; i++) {
      const dt = recentBlocks[i - 1].ts - recentBlocks[i].ts;
      if (dt > 0 && dt < 3600) blockTimes.push(dt);
    }
    const avgBlockTime = blockTimes.length
      ? blockTimes.reduce((a, b) => a + b, 0) / blockTimes.length
      : null;

    const nowMs = Date.now();
    let counts = this.overviewCountsCache;
    if (!counts || nowMs - counts.at >= this.overviewCountsTtlMs) {
      try {
        const agg = await this.explorer.blocks.countsSince(Math.floor(nowMs / 1000) - 86400);
        // Zero blocks in the window means "no data yet" (cold index) — report
        // unknown (null), never a misleading 0.
        counts = {
          at: nowMs,
          tx24h: agg.blocks ? agg.txCount : null,
          transfers24h: agg.blocks ? agg.tokenTransferCount : null,
        };
      } catch {
        // A cold run of the range aggregate under heavy I/O (indexer catch-up)
        // can exceed the api-role statement timeout. The overview page must not
        // 500 over one nicety stat: keep serving the previous figures (or
        // unknown), and back off ~10s before retrying rather than re-running a
        // struggling aggregate on every request.
        counts = {
          at: nowMs - this.overviewCountsTtlMs + 10_000,
          tx24h: counts?.tx24h ?? null,
          transfers24h: counts?.transfers24h ?? null,
        };
      }
      this.overviewCountsCache = counts;
    }

    return {
      network: {
        chainId: this.config.chainId,
        nativeSymbol: this.config.nativeSymbol,
        latestBlock: health.indexedBlock,
        chainHead: health.chainHead,
        indexerLag: health.lag,
        avgBlockTime,
        transactions24h: counts.tx24h,
        tokenTransfers24h: counts.transfers24h,
        totalTransactions: health.transactionCount,
        totalBlocks: health.blockCount,
      },
      indexer: {
        indexedBlock: health.indexedBlock,
        chainHead: health.chainHead,
        lag: health.lag,
        lastIndexedTs: health.lastIndexedTs,
        decoderVersion: health.decoderVersion,
      },
      latestBlocks,
      latestTransactions: latestTxs,
    };
  }

  /* ----------------------------- Blocks ----------------------------- */

  public async listBlocks(limit: number, cursor?: number) {
    const blocks = await this.explorer.blocks.latest(limit + 1, cursor);
    const items = blocks.slice(0, limit).map((b) => this.blockSummary(b));
    const nextCursor = blocks.length > limit ? blocks[limit - 1].number : undefined;
    return { items, cursor: nextCursor };
  }

  public async getBlock(numberOrHash: string) {
    const block = HASH_RE.test(numberOrHash)
      ? await this.explorer.blocks.getByHash(numberOrHash)
      : await this.explorer.blocks.getByNumber(Number(numberOrHash));
    if (!block) return null;
    const txs = (await this.explorer.transactions.byBlock(block.number, 500)).map((t) => this.txSummary(t));
    const categories: Record<string, number> = {};
    for (const t of txs) categories[t.category ?? "OTHER"] = (categories[t.category ?? "OTHER"] ?? 0) + 1;
    return {
      block: { ...block, entity: await this.labels.classify(block.miner ?? "") },
      transactions: txs,
      categoryDistribution: categories,
    };
  }

  /* --------------------------- Transactions --------------------------- */

  public async listTransactions(limit: number, cursor?: number | string) {
    const c = parseTransactionCursor(cursor);
    const txs = await this.explorer.transactions.latest(limit + 1, c?.block, c?.txIndex);
    const items = txs.slice(0, limit).map((t) => this.txSummary(t));
    const last = txs.length > limit ? txs[limit - 1] : undefined;
    return { items, cursor: last?.blockNumber, nextCursor: last ? `${last.blockNumber}:${last.txIndex}` : undefined };
  }

  public async getTransaction(hash: string) {
    const tx = await this.explorer.transactions.get(hash);
    if (!tx) return null;
    // A transaction's logs and transfers share its block. Passing it lets each
    // lookup reach one partition once Explorer Plan A partitions the tables,
    // and each applies its own table's retention floor: a transaction kept
    // past the base window still renders without its logs and transfers.
    const [rawLogs, rawTransfers, nativeTransferRow] = await Promise.all([
      this.explorer.logs.byTx(hash, tx.blockNumber),
      this.explorer.tokenTransfers.byTx(hash, tx.blockNumber),
      this.explorer.nativeTransfers.byTx(hash, tx.blockNumber),
    ]);
    const logs = rawLogs.map((l) => ({
      ...l,
      decoded: l.decoded ? safeJson(l.decoded) : null,
    }));
    const tokenTransfers = rawTransfers.map((t) => this.transferDto(t));
    const nativeTransfer = nativeTransferRow ?? null;
    const relatedAddresses = new Set<string>();
    relatedAddresses.add(tx.from);
    if (tx.to) relatedAddresses.add(tx.to);
    for (const t of tokenTransfers) {
      relatedAddresses.add(t.from);
      relatedAddresses.add(t.to);
      relatedAddresses.add(t.token);
    }
    const [relatedEntities, entityFrom, entityTo] = await Promise.all([
      Promise.all([...relatedAddresses].slice(0, 30).map((a) => this.entityRef(a))),
      this.entityRef(tx.from),
      tx.to ? this.entityRef(tx.to) : Promise.resolve(null),
    ]);

    return {
      transaction: { ...tx, entityFrom, entityTo },
      logs,
      tokenTransfers,
      nativeTransfer,
      relatedEntities,
    };
  }

  /* ----------------------------- Address ----------------------------- */

  public async getAddress(address: string) {
    const a = address.toLowerCase();
    const [stat, entity, creation, labels, riskLevel, uniqueCounterparties] = await Promise.all([
      this.explorer.addresses.get(a),
      this.labels.classify(a),
      this.explorer.contractCreations.get(a),
      this.labels.labelsFor(a),
      this.labels.riskLevel(a),
      this.countCounterpartiesCached(a),
    ]);
    // address_stats' sent/recv counters are maintained incrementally by the
    // indexer, so prefer their sum over COUNT(*) with an OR predicate.
    // Accepted skew: a self-transfer (from = to) bumps both counters, so it
    // counts twice here where the OR-count counted it once. Display, not
    // accounting. NO exact-count fallback: the from/to indexes were dropped
    // 2026-08-15 (see schema-explorer.sql), so the fallback was a full scan
    // of the 100M-row table — every never-seen address (any valid wallet can
    // claim a username and be looked up) hit the statement timeout and the
    // page 500'd. A missing stats row IS the answer: the indexer has never
    // seen this address, so its on-chain count here is zero.
    const transactionCount = stat ? stat.sentCount + stat.recvCount : 0;
    let nativeBalance: string | null;
    try {
      nativeBalance = (await this.client.getBalance(a)).toString();
    } catch {
      nativeBalance = null;
    }
    // USD garnish for the balance hero (additive field). Same contract as the
    // addressTokens pricing path: the value must be awaited (a bare Promise
    // JSON-serializes as {}), and a throwing/absent price source degrades to
    // null — it must never take the address page down. Double-precision wei→ETH
    // is fine here: this is a display value, not accounting.
    let nativeUsd: number | null = null;
    if (nativeBalance !== null && this.prices) {
      try {
        const price = await this.prices.getNativeUsd();
        if (price !== null) {
          const eth = Number(nativeBalance) / 1e18;
          nativeUsd = Number.isFinite(eth) ? eth * price : null;
        }
      } catch {
        nativeUsd = null;
      }
    }
    let isContract = Boolean(creation) || Boolean(stat?.isContract);
    if (!isContract && typeof this.client.getCode === "function") {
      try {
        const code = await this.client.getCode(a);
        isContract = Boolean(code && code !== "0x" && code.length > 2);
      } catch {
        // keep indexed classification
      }
    }
    return {
      address: a,
      entityType: entity.type,
      entitySubtype: entity.subtype,
      displayName: entity.displayName,
      labels,
      riskLevel,
      isContract,
      nativeSymbol: this.config.nativeSymbol,
      nativeBalance,
      nativeUsd,
      firstSeenTs: stat?.firstSeenTs ?? null,
      lastSeenTs: stat?.lastSeenTs ?? null,
      transactionCount,
      uniqueCounterparties,
      createdContracts: stat?.createdContracts ?? 0,
      creation: creation ?? null,
    };
  }

  /**
   * True when the indexer has EVER seen this address. The per-address list
   * queries below filter un-indexed columns (the from/to indexes were dropped
   * 2026-08-15 as unused), which is fine for seen addresses — their rows sit
   * near the head of the block-ordered walk — but a never-seen address made
   * the walk cover the whole 100M-row table before returning empty, and the
   * statement timeout turned that into a 500. One PK probe answers it first.
   */
  private async addressSeen(address: string): Promise<boolean> {
    return Boolean(await this.explorer.addresses.get(address.toLowerCase()));
  }

  public async addressTransactions(address: string, direction: "from" | "to" | "all", limit: number, cursor?: number | string) {
    if (!(await this.addressSeen(address))) return { items: [], cursor: undefined };
    const c = parseTransactionCursor(cursor);
    const txs = await this.explorer.transactions.byAddress(
      address, direction, limit + 1, c?.block ?? Number.MAX_SAFE_INTEGER, c?.txIndex ?? 0,
    );
    const items = txs.slice(0, limit).map((t) => this.txSummary(t));
    const last = txs.length > limit ? txs[limit - 1] : undefined;
    return { items, cursor: last?.blockNumber, nextCursor: last ? `${last.blockNumber}:${last.txIndex}` : undefined };
  }

  public async addressTransfers(address: string, limit: number, cursor?: number | string) {
    if (!(await this.addressSeen(address))) return { items: [], cursor: undefined };
    const c = parseTransferCursor(cursor);
    const rows = await this.explorer.tokenTransfers.byAddress(
      address, limit + 1, c?.block ?? Number.MAX_SAFE_INTEGER, c?.logIndex ?? 0,
    );
    const items = rows.slice(0, limit).map((t) => this.transferDto(t));
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return { items, cursor: last?.blockNumber, nextCursor: last ? `${last.blockNumber}:${last.logIndex}` : undefined };
  }

  public async addressCounterparties(address: string, limit: number) {
    const a = address.toLowerCase();
    const [outbound, inbound] = await Promise.all([
      this.explorer.relationships.outbound(a, limit * 2),
      this.explorer.relationships.inbound(a, limit * 2),
    ]);
    const map = new Map<string, {
      address: string;
      interactions: number;
      sent: number;
      received: number;
      valueSent: string;
      valueReceived: string;
      firstTs: number;
      lastTs: number;
      tokenTransfers: number;
    }>();
    const ensure = (peer: string) =>
      map.get(peer) ??
      map.set(peer, {
        address: peer,
        interactions: 0,
        sent: 0,
        received: 0,
        valueSent: "0",
        valueReceived: "0",
        firstTs: 0,
        lastTs: 0,
        tokenTransfers: 0,
      }).get(peer)!;

    for (const r of outbound) {
      const c = ensure(r.dst);
      c.interactions += r.txCount;
      c.sent += r.txCount;
      c.valueSent = addBig(c.valueSent, r.nativeValue);
      c.tokenTransfers += r.tokenTransferCount;
      c.firstTs = c.firstTs ? Math.min(c.firstTs, r.firstTs) : r.firstTs;
      c.lastTs = Math.max(c.lastTs, r.lastTs);
    }
    for (const r of inbound) {
      const c = ensure(r.src);
      c.interactions += r.txCount;
      c.received += r.txCount;
      c.valueReceived = addBig(c.valueReceived, r.nativeValue);
      c.tokenTransfers += r.tokenTransferCount;
      c.firstTs = c.firstTs ? Math.min(c.firstTs, r.firstTs) : r.firstTs;
      c.lastTs = Math.max(c.lastTs, r.lastTs);
    }

    const total = await this.countCounterpartiesCached(a);
    const items = await Promise.all(
      [...map.values()]
        .sort((x, y) => y.interactions - x.interactions)
        .slice(0, limit)
        .map(async (c) => ({
          ...c,
          entity: await this.entityRef(c.address),
          strength: this.strength({
            src: a,
            dst: c.address,
            txCount: c.interactions,
            successCount: 0,
            failCount: 0,
            nativeValue: addBig(c.valueSent, c.valueReceived),
            tokenTransferCount: c.tokenTransfers,
            firstTs: c.firstTs,
            lastTs: c.lastTs,
          }),
        })),
    );
    return { items, total };
  }

  /** ERC-20 token balances held by a wallet (materialized token_balances lookup). */
  public async addressTokens(address: string, limit: number) {
    const a = address.toLowerCase();
    const rows = await this.explorer.tokenTransfers.walletTokens(a, limit);
    // One batched listing read prices the whole wallet: primary-pool SPOT is
    // the token page's own price (the mark-price law) — the old recursive
    // tokenPriceUsd walk produced poisoned-route prices here (HOODRAT at
    // $492), which downstream trust filters dropped, leaving real holdings
    // unvalued. Unlisted tokens are honestly unpriced, never guessed.
    const listings = this.tokenListings
      ? await this.tokenListings.getMany(rows.map((r) => r.address)).catch(
          () => new Map<string, never>(),
        )
      : new Map<string, never>();
    const tokens = await Promise.all(
      rows.map(async (row) => {
        const meta = await this.tokens.get(row.address);
        // Pricing is garnish; a throwing price source must never 500 holdings.
        // No initializer: try and catch both assign, so one here would be dead.
        let priceUsd: number | null;
        try {
          const listing = listings.get(row.address.toLowerCase());
          const pair = listing ? await this.pairs.get(listing.primaryPool) : undefined;
          priceUsd =
            pair && this.prices
              ? await this.prices.spotPriceUsdFromPair(pair, row.address)
              : null;
        } catch {
          priceUsd = null;
        }
        return {
          tokenAddress: row.address,
          symbol: meta?.symbol ?? row.address.slice(2, 8).toUpperCase(),
          name: meta?.name ?? "Unknown Token",
          balance: row.balance,
          decimals: meta?.decimals ?? 18,
          priceUsd,
          image: meta?.logoUrl ?? null,
        };
      }),
    );
    return { tokens, total: tokens.length };
  }

  /* ------------------------------ Graph ------------------------------ */

  public async addressGraph(address: string, filters: GraphFilters): Promise<ExplorerGraphResponse> {
    const a = address.toLowerCase();
    const maxNodes = Math.min(filters.maxNodes ?? this.config.maxGraphNodes, this.config.maxGraphNodes);
    const direction = filters.direction ?? "all";
    const minInteractions = filters.minInteractions ?? 0;

    const rels: AddressRelationship[] = [];
    if (direction === "out" || direction === "all") rels.push(...(await this.explorer.relationships.outbound(a, maxNodes)));
    if (direction === "in" || direction === "all") rels.push(...(await this.explorer.relationships.inbound(a, maxNodes)));

    const rootNode = await this.graphNode(a);
    const nodes = new Map<string, GraphNode>([[a, rootNode]]);
    const edges: GraphEdge[] = [];
    let truncated = false;

    for (const r of rels) {
      if (r.txCount < minInteractions) continue;
      const peer = r.src === a ? r.dst : r.src;
      if (peer === a) continue;
      if (!nodes.has(peer)) {
        if (nodes.size >= maxNodes) {
          truncated = true;
          continue;
        }
        nodes.set(peer, await this.graphNode(peer, r.txCount));
      }
      const outbound = r.src === a;
      edges.push({
        id: `${r.src}-${r.dst}`,
        source: r.src,
        target: r.dst,
        direction: outbound ? "OUTBOUND" : "INBOUND",
        type: r.tokenTransferCount > 0 ? "TOKEN_TRANSFER" : r.contractCalls > 0 ? "CONTRACT_CALL" : "NATIVE_TRANSFER",
        transactionCount: r.txCount,
        firstSeen: r.firstTs ? new Date(r.firstTs * 1000).toISOString() : undefined,
        lastSeen: r.lastTs ? new Date(r.lastTs * 1000).toISOString() : undefined,
        strength: this.strength(r),
      });
    }

    return {
      rootNode,
      nodes: [...nodes.values()],
      edges,
      truncated,
      appliedFilters: { direction, maxNodes, minInteractions },
    };
  }

  public async tokenHolderGraph(address: string, filters: GraphFilters): Promise<ExplorerGraphResponse> {
    const a = address.toLowerCase();
    const maxNodes = Math.min(filters.maxNodes ?? this.config.maxGraphNodes, this.config.maxGraphNodes);
    const holders = await this.explorer.tokenTransfers.topHolders(a, Math.max(0, maxNodes - 1));
    const total = holders.reduce((s, h) => s + Number(h.balance), 0) || 1;

    const rootNode = await this.graphNode(a);
    rootNode.type = "TOKEN";
    const tokenMeta = await this.tokens.get(a);
    if (tokenMeta) {
      rootNode.symbol = tokenMeta.symbol;
      rootNode.name = tokenMeta.name;
    }
    const nodes: GraphNode[] = [rootNode];
    const edges: GraphEdge[] = [];

    for (const h of holders) {
      const node = await this.graphNode(h.address);
      node.metrics = { ...node.metrics, holderPercentage: (Number(h.balance) / total) * 100 };
      nodes.push(node);
      edges.push({
        id: `${a}-${h.address}`,
        source: a,
        target: h.address,
        direction: "OUTBOUND",
        type: "TOKEN_TRANSFER",
        transactionCount: 1,
        tokenAddresses: [a],
      });
    }

    return { rootNode, nodes, edges, truncated: false, appliedFilters: { maxNodes } };
  }

  /**
   * Bubble map for a token: top-holder "bubbles" (sized by balance share) plus the
   * funding/transfer relationships BETWEEN those holders — the inter-holder edges
   * that distinguish a bubble map from the star-shaped {@link tokenHolderGraph}.
   *
   * Data dependency: holders come from `token_transfers` and inter-holder edges
   * from `address_relationships`, both of which are ONLY populated when full-block
   * ingestion (`EXPLORER_CORE_INDEXER_ENABLED`) is running. Until then this returns
   * just the token root node (no bubbles/edges). The API contract is stable either
   * way, so it lights up the moment ingestion is turned on.
   *
   * Edge strength is a documented heuristic, NOT a claim of common ownership.
   */
  public async tokenBubbleMap(address: string, filters: GraphFilters): Promise<ExplorerGraphResponse> {
    const a = address.toLowerCase();
    const maxNodes = Math.min(filters.maxNodes ?? this.config.maxGraphNodes, this.config.maxGraphNodes);

    const cacheKey = `${a}|${maxNodes}`;
    const nowMs = Date.now();
    const cached = this.bubbleMapCache.get(cacheKey);
    if (cached && nowMs - cached.at < this.bubbleMapTtlMs) return cached.value;

    const holders = await this.explorer.tokenTransfers.topHolders(a, Math.max(1, maxNodes - 1));
    const totalBalance = holders.reduce((s, h) => s + Number(h.balance), 0) || 1;

    const rootNode = await this.graphNode(a);
    rootNode.type = "TOKEN";
    const tokenMeta = await this.tokens.get(a);
    if (tokenMeta) {
      rootNode.symbol = tokenMeta.symbol;
      rootNode.name = tokenMeta.name;
    }

    const nodes = new Map<string, GraphNode>([[a, rootNode]]);
    const holderSet = new Set<string>();
    const edges: GraphEdge[] = [];

    // Bubble nodes + ownership edge (token → holder), sized by balance share.
    for (const h of holders) {
      holderSet.add(h.address);
      const node = await this.graphNode(h.address);
      node.metrics = { ...node.metrics, holderPercentage: (Number(h.balance) / totalBalance) * 100 };
      nodes.set(h.address, node);
      edges.push({
        id: `${a}-${h.address}`,
        source: a,
        target: h.address,
        direction: "OUTBOUND",
        type: "TOKEN_TRANSFER",
        transactionCount: 1,
        tokenAddresses: [a],
      });
    }

    // Inter-holder funding/transfer edges: only when BOTH ends are top holders.
    const seenEdge = new Set<string>();
    for (const holder of holderSet) {
      for (const r of await this.explorer.relationships.outbound(holder, maxNodes)) {
        if (r.src === r.dst || !holderSet.has(r.dst)) continue;
        const key = `${r.src}->${r.dst}`;
        if (seenEdge.has(key)) continue;
        seenEdge.add(key);
        edges.push({
          id: `rel-${r.src}-${r.dst}`,
          source: r.src,
          target: r.dst,
          direction: "OUTBOUND",
          type:
            r.tokenTransferCount > 0
              ? "TOKEN_TRANSFER"
              : r.contractCalls > 0
                ? "CONTRACT_CALL"
                : "NATIVE_TRANSFER",
          transactionCount: r.txCount,
          firstSeen: r.firstTs ? new Date(r.firstTs * 1000).toISOString() : undefined,
          lastSeen: r.lastTs ? new Date(r.lastTs * 1000).toISOString() : undefined,
          strength: this.strength(r),
        });
      }
    }

    // Launch bundling: early-buy waves + shared funders among top holders.
    let launchTs: number | null = null;
    const creation = await this.explorer.contractCreations.get(a);
    if (creation?.ts) launchTs = creation.ts;
    if (launchTs == null) {
      for (const l of await this.launches.list(200)) {
        if (l.token?.toLowerCase() === a && l.ts) {
          launchTs = l.ts;
          break;
        }
      }
    }

    const bundling = await new BundlingAnalyzer(this.explorer).analyze(
      a,
      [...holderSet],
      launchTs,
    );
    const bundledWith: Record<string, string[]> = {};
    for (const [addr, peers] of bundling.bundledWith) bundledWith[addr] = peers;

    const response: ExplorerGraphResponse = {
      rootNode,
      nodes: [...nodes.values()],
      edges,
      truncated: holders.length >= maxNodes - 1,
      appliedFilters: { maxNodes },
      bundles: bundling.clusters,
      bundledWith,
    };

    if (this.bubbleMapCache.size >= this.bubbleMapCacheMax) {
      for (const [k, v] of this.bubbleMapCache) {
        if (nowMs - v.at >= this.bubbleMapTtlMs) this.bubbleMapCache.delete(k);
      }
      if (this.bubbleMapCache.size >= this.bubbleMapCacheMax) {
        const oldest = this.bubbleMapCache.keys().next().value;
        if (oldest !== undefined) this.bubbleMapCache.delete(oldest);
      }
    }
    this.bubbleMapCache.set(cacheKey, { at: nowMs, value: response });
    return response;
  }

  public async node(address: string): Promise<GraphNode> {
    return this.graphNode(address.toLowerCase());
  }

  /* ------------------------------ Token ------------------------------ */

  public async getToken(address: string) {
    const a = address.toLowerCase();
    const token = await this.tokens.get(a);
    if (!token) return null;
    const launch = await this.launches.get(a);
    // Launch rows only cover launchpad tokens. Ordinary ERC-20 deployments are
    // recorded in contract_creations by the core indexer, so fall back there —
    // creator/creation-tx provenance should be complete for every token.
    const creation = launch ? null : await this.explorer.contractCreations.get(a);
    const pairs = (await this.pairs.listByToken(a)).slice(0, 25).map((p) => ({
      address: p.address,
      token0: p.token0,
      token1: p.token1,
      version: p.version,
      factory: p.factory,
    }));
    const [transferCount, holderCount, labels] = await Promise.all([
      this.explorer.tokenTransfers.countByToken(a),
      this.explorer.tokenTransfers.holderCount(a),
      this.labels.labelsFor(a),
    ]);
    return {
      address: a,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      totalSupply: token.totalSupply,
      logoUrl: token.logoUrl ?? null,
      firstSeenBlock: token.firstSeenBlock,
      deployer: launch?.deployer ?? creation?.creator ?? null,
      deploymentTx: launch?.txHash ?? creation?.txHash ?? null,
      // Additive fields (2026-07): creation block/timestamp for the explorer
      // token page. Null when neither a launch nor a creation row is indexed.
      creationBlock: launch?.block ?? creation?.blockNumber ?? null,
      creationTs: launch?.ts ?? creation?.ts ?? null,
      transferCount,
      holderCount,
      pools: pairs,
      labels,
      entityType: "TOKEN" as const,
    };
  }

  /**
   * A token's transfers, newest first, paged by a composite (block, logIndex)
   * tuple so a single block holding more transfers than one page (mint bursts)
   * pages through completely instead of skipping the block's remainder. The
   * request accepts the legacy bare block number OR the opaque
   * `"<block>:<logIndex>"` string; the response carries BOTH the legacy
   * `cursor` (block number, additive-contract compatibility) and the composite
   * `nextCursor` new clients should prefer.
   */
  public async tokenTransfers(address: string, limit: number, cursor?: number | string) {
    const c = parseTransferCursor(cursor);
    const rows = await this.explorer.tokenTransfers.byToken(
      address,
      limit + 1,
      c?.block ?? Number.MAX_SAFE_INTEGER,
      c?.logIndex ?? 0,
    );
    const items = rows.slice(0, limit).map((t) => this.transferDto(t));
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items,
      cursor: last?.blockNumber,
      nextCursor: last ? `${last.blockNumber}:${last.logIndex}` : undefined,
    };
  }

  /**
   * Batch holder counts — count-only, none of tokenHolders' list/entity
   * work. Feeds the fan cards' Hodl stat (≤30 per call, one indexed COUNT
   * per token).
   */
  public async holderCounts(addresses: string[]): Promise<Record<string, number>> {
    const unique = [...new Set(addresses.map((a) => a.toLowerCase()))].slice(0, 30);
    const out: Record<string, number> = {};
    await Promise.all(
      unique.map(async (a) => {
        out[a] = await this.explorer.tokenTransfers.holderCount(a);
      }),
    );
    return out;
  }

  public async tokenHolders(address: string, limit: number) {
    const a = address.toLowerCase();
    const [holders, holderCount] = await Promise.all([
      this.explorer.tokenTransfers.topHolders(a, limit),
      this.explorer.tokenTransfers.holderCount(a),
    ]);
    const token = await this.tokens.get(a);
    const supply = token && token.totalSupply !== "0" ? Number(token.totalSupply) : holders.reduce((s, h) => s + Number(h.balance), 0);
    return {
      holders: await Promise.all(
        holders.map(async (h) => ({
          address: h.address,
          balance: h.balance,
          share: supply > 0 ? (Number(h.balance) / supply) * 100 : null,
          entity: await this.entityRef(h.address),
        })),
      ),
      total: holders.length,
      // True positive-balance holder count (indexed COUNT), not just the returned page.
      holderCount,
      totalSupply: token?.totalSupply ?? null,
      decimals: token?.decimals ?? null,
    };
  }

  /* ------------------------------- NFTs ------------------------------ */

  /** Whether the NFT feature (index + endpoints) is switched on. */
  public get nftEnabled(): boolean {
    return this.config.flags.nft === true;
  }

  /**
   * A wallet's NFTs — ERC-721 ownership rows MERGED with positive ERC-1155
   * balances — newest-acquired first, per the shared DTO contract:
   * `{ items: NftItem[], total: number }`. 1155 items carry the additive
   * `standard: "erc1155"` + `amount` fields; 721 items omit `amount`.
   *
   * Paging: both sources are fetched to `offset + limit` depth and merge-sorted
   * by (lastBlock, lastLogIndex) before slicing — a single offset cannot be
   * split across two independently-ordered listings. Depth is bounded by the
   * route caps (limit ≤ 100, offset ≤ 10k) and the rows are narrow.
   *
   * Metadata (tokenURI / uri(id) → image) is resolved lazily for at most
   * {@link NFT_METADATA_BATCH} tokens per standard per request and cached, so
   * galleries warm up as they are viewed without ever stampeding the RPC.
   */
  public async addressNfts(address: string, limit: number, offset = 0): Promise<{ items: NftItem[]; total: number }> {
    if (!this.nftEnabled) return { items: [], total: 0 };
    const a = address.toLowerCase();
    const depth = offset + limit;
    const [rows721, rows1155, count721, count1155] = await Promise.all([
      this.explorer.nft.tokensByOwner(a, depth, 0),
      this.explorer.nft.holdings1155ByOwner(a, depth, 0),
      this.explorer.nft.countByOwner(a),
      this.explorer.nft.count1155ByOwner(a),
    ]);

    type MergedRow =
      | { standard: "erc721"; row: StoredNftToken }
      | { standard: "erc1155"; row: StoredNft1155Balance };
    const merged: MergedRow[] = [
      ...rows721.map((row) => ({ standard: "erc721" as const, row })),
      ...rows1155.map((row) => ({ standard: "erc1155" as const, row })),
    ];
    merged.sort(
      (x, y) =>
        y.row.lastBlock - x.row.lastBlock || y.row.lastLogIndex - x.row.lastLogIndex,
    );
    const page = merged.slice(offset, offset + limit);

    // Lazy metadata for just the served page, per standard.
    const page721 = page.filter((m): m is Extract<MergedRow, { standard: "erc721" }> => m.standard === "erc721");
    const page1155 = page.filter((m): m is Extract<MergedRow, { standard: "erc1155" }> => m.standard === "erc1155");
    const resolved721 = await this.resolveNftMetadata(page721.map((m) => m.row));
    const meta721 = new Map(resolved721.map((t) => [`${t.contract}|${t.tokenId}`, t]));
    const meta1155 = await this.resolve1155Metadata(page1155.map((m) => m.row));

    const contracts = [...new Set(page.map((m) => m.row.contract))];
    const metaByContract = new Map(
      await Promise.all(
        contracts.map(async (c) => [c, await this.nftCollectionMeta(c)] as const),
      ),
    );

    const items: NftItem[] = page.map((m) => {
      const meta = metaByContract.get(m.row.contract);
      const key = `${m.row.contract}|${m.row.tokenId}`;
      if (m.standard === "erc721") {
        const t = meta721.get(key) ?? m.row;
        return {
          contract: t.contract,
          tokenId: t.tokenId,
          standard: "erc721" as const,
          name: meta?.name ?? null,
          symbol: meta?.symbol ?? null,
          tokenUri: t.tokenUri,
          imageUrl: t.imageUrl,
          acquiredTs: t.lastTs || null,
        };
      }
      const u = meta1155.get(key);
      return {
        contract: m.row.contract,
        tokenId: m.row.tokenId,
        standard: "erc1155" as const,
        name: meta?.name ?? null,
        symbol: meta?.symbol ?? null,
        tokenUri: u?.tokenUri ?? m.row.tokenUri,
        imageUrl: u?.imageUrl ?? m.row.imageUrl,
        acquiredTs: m.row.lastTs || null,
        amount: m.row.amount,
      };
    });
    return { items, total: count721 + count1155 };
  }

  /**
   * A wallet's NFT holdings rolled up per collection — held counts (721 rows
   * counted + positive 1155 balances summed), the collection's registry
   * name/cover, and the 24h floor WITH its provenance so "est. value"
   * (floor × held) is labeled, never presented as a live quote. One grouped
   * read + one batched floor read: the Nestfolio Collections Held table and
   * treemap NFT tiles come from this single call.
   */
  public async nftHoldingsSummary(address: string): Promise<{
    holdings: Array<{
      contract: string;
      name: string | null;
      symbol: string | null;
      coverImage: string | null;
      heldCount: number;
      lastTs: number;
      floorNative: number | null;
      floorSource: "listing" | "last_sale" | null;
      /** floorNative × heldCount; null whenever the floor is unknown. */
      estValueNative: number | null;
    }>;
  }> {
    if (!this.nftEnabled) return { holdings: [] };
    const a = address.toLowerCase();
    const rows = await this.explorer.nft.holdingsSummaryByOwner(a, 60);
    if (rows.length === 0) return { holdings: [] };
    const floors = await this.explorer.nftMarket.floorDetailsFor(rows.map((r) => r.contract));
    const holdings = await Promise.all(
      rows.map(async (r) => {
        // Registry row first (name + cover in one PK read); collections that
        // never sold have no registry row — fall back to the cached
        // name()/symbol() reads and go coverless rather than guessing.
        const reg = await this.explorer.nftMarket.getCollection(r.contract);
        const meta = reg ? null : await this.nftCollectionMeta(r.contract);
        const floor = floors.get(r.contract);
        const floorNative = floor?.floorNative ?? null;
        return {
          contract: r.contract,
          name: reg?.name ?? meta?.name ?? null,
          symbol: reg?.symbol ?? meta?.symbol ?? null,
          coverImage: reg?.coverImage ?? null,
          heldCount: r.heldCount,
          lastTs: r.lastTs,
          floorNative,
          floorSource: floorNative !== null ? (floor?.floorSource ?? null) : null,
          estValueNative: floorNative !== null ? floorNative * r.heldCount : null,
        };
      }),
    );
    return { holdings };
  }

  /**
   * Collection overview: counts from the index + name/symbol (cached reads).
   * Covers both standards; `standard` (additive field) reports which one the
   * contract indexes as — ERC-721 wins for the rare dual-standard contract,
   * matching {@link getContract}'s tokenStandard precedence. Dual-standard
   * counts are summed (display figures; an owner holding under both standards
   * counts once per standard — accepted display skew, not accounting).
   */
  public async nftCollection(contract: string) {
    if (!this.nftEnabled) return null;
    const a = contract.toLowerCase();
    const [s721, s1155] = await Promise.all([
      this.explorer.nft.collectionStats(a),
      this.explorer.nft.collection1155Stats(a),
    ]);
    const has721 = s721.tokenCount > 0 || s721.transferCount > 0;
    const has1155 = s1155.tokenCount > 0 || s1155.transferCount > 0;
    if (!has721 && !has1155) return null;
    const meta = await this.nftCollectionMeta(a);
    return {
      contract: a,
      name: meta.name,
      symbol: meta.symbol,
      standard: has721 ? ("erc721" as const) : ("erc1155" as const),
      holderCount: s721.holderCount + s1155.holderCount,
      tokenCount: s721.tokenCount + s1155.tokenCount,
      transferCount: s721.transferCount + s1155.transferCount,
    };
  }

  /**
   * A collection's ERC-721 transfers, newest first, paged by the same
   * composite (block, logIndex) tuple as {@link tokenTransfers} — the two
   * transfer listings share one pagination idiom, so a mint burst that packs
   * more transfers than a page into one block pages through completely.
   * Accepts the legacy bare block cursor; responds with legacy `cursor` AND
   * the composite `nextCursor` new clients should prefer.
   */
  public async nftCollectionTransfers(contract: string, limit: number, cursor?: number | string) {
    if (!this.nftEnabled) {
      return {
        items: [],
        cursor: undefined as number | undefined,
        nextCursor: undefined as string | undefined,
      };
    }
    const c = parseTransferCursor(cursor);
    const rows = await this.explorer.nft.transfersByContract(
      contract,
      limit + 1,
      c?.block ?? Number.MAX_SAFE_INTEGER,
      c?.logIndex ?? 0,
    );
    const items = rows.slice(0, limit).map((t) => this.nftTransferDto(t));
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items,
      cursor: last?.blockNumber,
      nextCursor: last ? `${last.blockNumber}:${last.logIndex}` : undefined,
    };
  }

  private nftTransferDto(t: StoredNftTransfer) {
    return {
      txHash: t.txHash,
      logIndex: t.logIndex,
      blockNumber: t.blockNumber,
      ts: t.ts,
      contract: t.contract,
      tokenId: t.tokenId,
      from: t.from,
      to: t.to,
      standard: "erc721" as const,
      isMint: t.from === ZERO_ADDRESS,
      isBurn: t.to === ZERO_ADDRESS || t.to === DEAD_ADDRESS,
    };
  }

  /* ---------------------------- NFT market ---------------------------- */

  /** Whether the NFT market feature (sales tape + stats + endpoints) is on. */
  public get nftMarketEnabled(): boolean {
    return this.config.flags.nftMarket === true;
  }

  /**
   * Collections leaderboard from nft_collection_stats. Default sort is
   * unique_buyers (people, not volume — the wash-resistant default) and the
   * eligibility floor hides collections under {@link NFT_MARKET_MIN_LIFETIME_SALES}
   * lifetime sales unless `all` is set.
   */
  public async nftMarketCollections(opts: {
    windowSec: number;
    sort: NftLeaderboardSort;
    limit: number;
    all: boolean;
  }) {
    if (!this.nftMarketEnabled) {
      return { enabled: false, windowSec: opts.windowSec, sort: opts.sort, items: [] };
    }
    const rows = await this.explorer.nftMarket.leaderboard(
      opts.windowSec,
      opts.sort,
      opts.limit,
      opts.all ? 0 : NFT_MARKET_MIN_LIFETIME_SALES,
    );
    // Coverage header counters — meta reads only (the stats job's full pass
    // writes them); null until the first full pass, and the UI then renders
    // no coverage line rather than a guess.
    const [salesIndexed, venueAttributed, coverageTs] = await Promise.all([
      this.explorer.meta.getNumber(META_NFT_SALES_TOTAL),
      this.explorer.meta.getNumber(META_NFT_SALES_ATTRIBUTED),
      this.explorer.meta.getNumber(META_NFT_COVERAGE_TS),
    ]);
    return {
      enabled: true,
      windowSec: opts.windowSec,
      sort: opts.sort,
      coverage:
        salesIndexed != null && venueAttributed != null
          ? { salesIndexed, venueAttributed, computedTs: coverageTs ?? null }
          : null,
      items: rows.map((r) => ({
        ...this.nftCollectionSummaryDto(r.collection),
        window: this.nftWindowStatsDto(r.stats),
      })),
    };
  }

  /** One collection's market detail: all windows + venues seen + wash detail. */
  public async nftMarketCollection(contract: string) {
    if (!this.nftMarketEnabled) return null;
    const a = contract.toLowerCase();
    const [collection, windows, venues] = await Promise.all([
      this.explorer.nftMarket.getCollection(a),
      this.explorer.nftMarket.statsForContract(a),
      this.explorer.nftMarket.venuesSeen(a),
    ]);
    if (!collection && windows.length === 0) return null;
    return {
      ...(collection
        ? this.nftCollectionSummaryDto(collection)
        : { contract: a, name: null, symbol: null, standard: null, holderCount: 0, lifetimeSales: 0, firstSaleTs: null, lastActivityTs: null }),
      venues,
      windows: windows.map((w) => this.nftWindowStatsDto(w)),
      // Wash detail alongside the per-window scores so the UI can explain them.
      wash: windows.map((w) => ({
        windowSec: w.windowSec,
        score: w.washScore,
        reasons: parseWashReasons(w.washReasons),
      })),
    };
  }

  /**
   * The normalized sales tape, newest first, cursor-paged by the composite
   * `"block:logIndex:fillIndex"` position (same idiom family as the transfer
   * listings' block:log cursor).
   */
  public async nftMarketTape(contract: string, limit: number, cursor?: string) {
    if (!this.nftMarketEnabled) {
      return { items: [], nextCursor: undefined as string | undefined };
    }
    const parsed = parseSaleCursor(cursor);
    const rows = await this.explorer.nftMarket.salesByContract(contract, limit + 1, parsed);
    const page = rows.slice(0, limit);
    // One batched read decorates the page with stored token images (the image
    // job fills these lazily; rows without one simply carry null).
    const images = await this.explorer.nftMarket.imagesFor(
      contract,
      [...new Set(page.map((s) => s.tokenId))],
    );
    const items = page.map((s) => ({ ...this.nftSaleDto(s), image: images.get(s.tokenId) ?? null }));
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      items,
      nextCursor: last ? `${last.blockNumber}:${last.logIndex}:${last.fillIndex}` : undefined,
    };
  }

  /**
   * One token's popup detail: image, owner, full sale history. Listings and
   * offers are DELIBERATELY absent from this DTO — nft_listings is empty
   * chain-wide (nothing ingests it yet) and offers are not indexed at all, so
   * serving those fields would be claims without data. Additive when real.
   */
  public async nftMarketTokenDetail(contract: string, tokenId: string) {
    if (!this.nftMarketEnabled) return null;
    return await this.explorer.nftMarket.tokenDetail(contract, tokenId, 25);
  }

  /** The /nft page's live feed: newest sales across every collection. */
  public async nftMarketRecentSales(limit: number) {
    if (!this.nftMarketEnabled) return { items: [] };
    return { items: await this.explorer.nftMarket.recentSalesAcrossCollections(limit) };
  }

  /**
   * The collection gallery: id-ordered tokens with images, offset-paged with
   * the total so the UI can page honestly ("page 3 of 41", a real Next gate).
   */
  public async nftMarketTokens(contract: string, limit: number, offset: number) {
    if (!this.nftMarketEnabled) {
      return { items: [], total: 0 };
    }
    return await this.explorer.nftMarket.tokensPage(contract, limit, offset);
  }

  /**
   * The hero ranking: tokens by their highest sale ever, images attached.
   * Labeled TOP SALES, not rarity — trait metadata is not ingested yet
   * (nft_tokens.metadata is empty chain-wide as of 2026-08-26), so price is
   * the only per-token distinction the index can honestly rank by.
   */
  public async nftMarketTopSales(contract: string, limit: number) {
    if (!this.nftMarketEnabled) return { items: [] };
    const ranked = await this.explorer.nftMarket.topSaleTokens(contract, limit);
    const images = await this.explorer.nftMarket.imagesFor(
      contract,
      ranked.map((r) => r.tokenId),
    );
    return {
      items: ranked.map((r) => ({ ...r, image: images.get(r.tokenId) ?? null })),
    };
  }

  private nftCollectionSummaryDto(c: StoredNftCollection) {
    return {
      contract: c.contract,
      // "" is the checked-empty sentinel (see NftStatsJob) — serve it as null.
      name: c.name || null,
      symbol: c.symbol || null,
      standard: c.standard,
      holderCount: c.holderCount,
      lifetimeSales: c.lifetimeSales,
      firstSaleTs: c.firstSaleTs,
      lastActivityTs: c.lastActivityTs,
      coverImage: c.coverImage,
    };
  }

  private nftWindowStatsDto(s: NftCollectionWindowStats) {
    return {
      windowSec: s.windowSec,
      saleCount: s.saleCount,
      volumeNative: s.volumeNative,
      // AMM figures ride separately — never blended into the sale figures.
      ammCount: s.ammCount,
      ammVolumeNative: s.ammVolumeNative,
      uniqueBuyers: s.uniqueBuyers,
      uniqueSellers: s.uniqueSellers,
      medianNative: s.medianNative,
      // floorSource ALWAYS travels next to floorNative (DTO contract).
      floorNative: s.floorNative,
      floorSource: s.floorSource,
      holders: s.holders,
      top10Share: s.top10Share,
      washScore: s.washScore,
      washReasons: parseWashReasons(s.washReasons),
      computedTs: s.computedTs,
    };
  }

  private nftSaleDto(s: StoredNftSale) {
    return {
      txHash: s.txHash,
      logIndex: s.logIndex,
      fillIndex: s.fillIndex,
      blockNumber: s.blockNumber,
      ts: s.ts,
      contract: s.contract,
      tokenId: s.tokenId,
      standard: s.standard,
      amount: s.amount,
      buyer: s.buyer,
      seller: s.seller,
      venue: s.venue,
      kind: s.kind,
      currency: s.currency,
      priceRaw: s.priceRaw,
      priceNative: s.priceNative,
    };
  }

  /**
   * Lazily resolve tokenURI for rows that never resolved (or whose failed
   * attempt has gone stale): ONE bounded concurrent batch of ≤12 eth_calls,
   * fail-soft per token — a reverting/dead contract gets its attempt stamped
   * (so page views don't re-call it until the retry window passes) and renders
   * as a placeholder. v1 stores only tokenUri (+ image when the URI itself is
   * displayable); no server-side JSON metadata fetch.
   */
  private async resolveNftMetadata(rows: StoredNftToken[]): Promise<StoredNftToken[]> {
    const now = Math.floor(Date.now() / 1000);
    const pending = rows
      .filter(
        (t) =>
          t.tokenUri === null &&
          (t.metadataFetchedTs === null || now - t.metadataFetchedTs > NFT_METADATA_RETRY_SEC),
      )
      .slice(0, NFT_METADATA_BATCH);
    if (pending.length === 0) return rows;

    const updated = new Map<string, { tokenUri: string | null; imageUrl: string | null }>();
    await Promise.all(
      pending.map(async (t) => {
        let tokenUri: string | null = null;
        let imageUrl: string | null = null;
        try {
          const res = await this.client.call(
            t.contract,
            ERC721.encodeFunctionData("tokenURI", [BigInt(t.tokenId)]),
          );
          const raw = ERC721.decodeFunctionResult("tokenURI", res)[0] as string;
          ({ tokenUri, imageUrl } = resolveNftUris(String(raw)));
          // Fully on-chain metadata blows the 2KB URI cap; the image inside
          // is still recoverable locally (bounded by safeImageUrl).
          if (tokenUri === null && imageUrl === null) {
            imageUrl = imageFromRawTokenUri(String(raw));
          }
        } catch {
          // fail-soft: stamp the attempt below so this token is not re-called
          // on every page view; it retries after NFT_METADATA_RETRY_SEC.
        }
        try {
          await this.explorer.nft.setMetadata(t.contract, t.tokenId, tokenUri, imageUrl, now);
          updated.set(`${t.contract}|${t.tokenId}`, { tokenUri, imageUrl });
        } catch {
          // cache write is best-effort; the response below still carries the value
          updated.set(`${t.contract}|${t.tokenId}`, { tokenUri, imageUrl });
        }
      }),
    );

    return rows.map((t) => {
      const u = updated.get(`${t.contract}|${t.tokenId}`);
      return u ? { ...t, tokenUri: u.tokenUri, imageUrl: u.imageUrl, metadataFetchedTs: now } : t;
    });
  }

  /**
   * ERC-1155 twin of {@link resolveNftMetadata}: uri(id) with the spec's
   * hex-padded `{id}` substitution applied, one bounded batch per request,
   * fail-soft per token with the attempt stamped in the per-token cache
   * (nft_1155_tokens) so dead contracts are not re-called on every view.
   * Returns resolved values keyed by `contract|tokenId` for the whole page
   * (cached rows included via their joined columns on the balance row).
   */
  private async resolve1155Metadata(
    rows: StoredNft1155Balance[],
  ): Promise<Map<string, { tokenUri: string | null; imageUrl: string | null }>> {
    const out = new Map<string, { tokenUri: string | null; imageUrl: string | null }>();
    const now = Math.floor(Date.now() / 1000);
    const seen = new Set<string>();
    const pending: StoredNft1155Balance[] = [];
    for (const t of rows) {
      const key = `${t.contract}|${t.tokenId}`;
      if (seen.has(key)) continue; // metadata is per token — resolve each once
      seen.add(key);
      if (
        t.tokenUri === null &&
        (t.metadataFetchedTs === null || now - t.metadataFetchedTs > NFT_METADATA_RETRY_SEC)
      ) {
        pending.push(t);
      }
    }
    const batch = pending.slice(0, NFT_METADATA_BATCH);
    await Promise.all(
      batch.map(async (t) => {
        let tokenUri: string | null = null;
        let imageUrl: string | null = null;
        try {
          const res = await this.client.call(
            t.contract,
            ERC1155.encodeFunctionData("uri", [BigInt(t.tokenId)]),
          );
          const raw = ERC1155.decodeFunctionResult("uri", res)[0] as string;
          const substituted = substitute1155Id(String(raw), t.tokenId);
          ({ tokenUri, imageUrl } = resolveNftUris(substituted));
          // Same oversize on-chain data-JSON salvage as the ERC-721 path.
          if (tokenUri === null && imageUrl === null) {
            imageUrl = imageFromRawTokenUri(substituted);
          }
        } catch {
          // fail-soft: stamp the attempt below so this token is not re-called
          // on every page view; it retries after NFT_METADATA_RETRY_SEC.
        }
        try {
          await this.explorer.nft.set1155Metadata(t.contract, t.tokenId, tokenUri, imageUrl, now);
        } catch {
          // cache write is best-effort; the response below still carries the value
        }
        out.set(`${t.contract}|${t.tokenId}`, { tokenUri, imageUrl });
      }),
    );
    return out;
  }

  /** Collection name/symbol: tokens table first, then cached on-chain reads. */
  private async nftCollectionMeta(contract: string): Promise<{ name: string | null; symbol: string | null }> {
    const hit = this.nftCollectionMetaCache.get(contract);
    if (hit) return hit;

    let name: string | null;
    let symbol: string | null;
    const known = await this.tokens.get(contract);
    if (known) {
      name = known.name;
      symbol = known.symbol;
    } else {
      // name()/symbol() share the ERC-20 signatures — same eth_call idiom as
      // Contracts.ts, fail-soft to null (many collections implement neither).
      [name, symbol] = await Promise.all([
        this.readNftString(contract, "name"),
        this.readNftString(contract, "symbol"),
      ]);
    }

    const value = { name, symbol };
    if (this.nftCollectionMetaCache.size >= this.nftCollectionMetaCacheMax) {
      const oldest = this.nftCollectionMetaCache.keys().next().value;
      if (oldest !== undefined) this.nftCollectionMetaCache.delete(oldest);
    }
    this.nftCollectionMetaCache.set(contract, value);
    return value;
  }

  private async readNftString(contract: string, fn: "name" | "symbol"): Promise<string | null> {
    try {
      const res = await this.client.call(contract, ERC721.encodeFunctionData(fn));
      const out = (ERC721.decodeFunctionResult(fn, res)[0] as string).trim();
      return out || null;
    } catch {
      return null;
    }
  }

  /* ---------------------------- Contract ----------------------------- */

  public async getContract(address: string) {
    const a = address.toLowerCase();
    const [creation, stat, entity, labels, transactionCount] = await Promise.all([
      this.explorer.contractCreations.get(a),
      this.explorer.addresses.get(a),
      this.labels.classify(a),
      this.labels.labelsFor(a),
      this.explorer.transactions.countForAddress(a),
    ]);
    const token = await this.tokens.get(a);
    const pair = await this.pairs.get(a);
    // NFT activity in the NFT index outranks the ERC-20 tokens table: a
    // collection whose Transfer(…, tokenId) / TransferSingle logs we indexed
    // is an NFT contract even when something also recorded it as a "token".
    // ERC-721 wins for the rare dual-standard contract (matches nftCollection).
    const is721Contract = this.nftEnabled && (await this.explorer.nft.hasActivity(a));
    const is1155Contract =
      this.nftEnabled && !is721Contract && (await this.explorer.nft.has1155Activity(a));
    if (!creation && !stat?.isContract && !token && !pair && !is721Contract && !is1155Contract) {
      return null;
    }
    return {
      address: a,
      entityType: entity.type,
      creator: creation?.creator ?? null,
      creationTx: creation?.txHash ?? null,
      creationBlock: creation?.blockNumber ?? null,
      bytecodeHash: creation?.bytecodeHash ?? null,
      isProxy: Boolean(creation?.isProxy),
      implementation: creation?.implementation ?? null,
      tokenStandard: is721Contract ? "ERC-721" : is1155Contract ? "ERC-1155" : token ? "ERC-20" : null,
      isPool: Boolean(pair),
      labels,
      verified: false,
      transactionCount,
    };
  }

  /* ------------------------------ Pool ------------------------------- */

  public async getPool(address: string) {
    const a = address.toLowerCase();
    const pair = await this.pairs.get(a);
    if (!pair) return null;
    const token0 = await this.tokens.get(pair.token0);
    const token1 = await this.tokens.get(pair.token1);
    return {
      address: a,
      version: pair.version,
      factory: pair.factory,
      createdBlock: pair.createdBlock,
      token0: { address: pair.token0, symbol: token0?.symbol ?? null, name: token0?.name ?? null, decimals: token0?.decimals ?? null },
      token1: { address: pair.token1, symbol: token1?.symbol ?? null, name: token1?.name ?? null, decimals: token1?.decimals ?? null },
      reserve0: pair.reserve0,
      reserve1: pair.reserve1,
      labels: await this.labels.labelsFor(a),
    };
  }

  /* ------------------------------ Search ----------------------------- */

  public async search(q: string, limit: number) {
    const query = q.trim();
    const results: Array<Record<string, unknown>> = [];
    if (!query) return { results };

    if (HASH_RE.test(query)) {
      if (await this.explorer.transactions.get(query)) {
        results.push({ type: "transaction", hash: query.toLowerCase() });
      }
      if (await this.explorer.blocks.getByHash(query)) {
        results.push({ type: "block", hash: query.toLowerCase() });
      }
      return { results };
    }

    if (/^0x[0-9a-fA-F]{40}$/.test(query)) {
      const a = query.toLowerCase();
      const entity = await this.labels.classify(a);
      results.push({
        type: entity.type === "TOKEN" ? "token" : entity.type === "LIQUIDITY_POOL" ? "pool" : entity.type === "CONTRACT" || entity.type === "PROXY" ? "contract" : "address",
        address: a,
        chainId: this.config.chainId,
        entityType: entity.type,
        displayName: entity.displayName,
      });
      return { results };
    }

    if (/^\d+$/.test(query)) {
      const block = await this.explorer.blocks.getByNumber(Number(query));
      if (block) results.push({ type: "block", number: block.number, hash: block.hash });
    }

    for (const t of await this.searchTokensCached(query, limit)) {
      results.push({
        type: "token",
        address: t.address,
        chainId: this.config.chainId,
        symbol: t.symbol,
        name: t.name,
      });
    }

    return { results: results.slice(0, limit) };
  }

  /* ---------------------------- Internals ---------------------------- */

  /** relationships.countCounterparties behind a short per-address cache. */
  private async countCounterpartiesCached(address: string): Promise<number> {
    const now = Date.now();
    const hit = this.counterpartyCountCache.get(address);
    if (hit && now - hit.at < this.counterpartyCountTtlMs) return hit.value;
    const value = await this.explorer.relationships.countCounterparties(address);
    if (this.counterpartyCountCache.size >= this.counterpartyCountCacheMax) {
      for (const [k, v] of this.counterpartyCountCache) {
        if (now - v.at >= this.counterpartyCountTtlMs) this.counterpartyCountCache.delete(k);
      }
      if (this.counterpartyCountCache.size >= this.counterpartyCountCacheMax) {
        const oldest = this.counterpartyCountCache.keys().next().value;
        if (oldest !== undefined) this.counterpartyCountCache.delete(oldest);
      }
    }
    this.counterpartyCountCache.set(address, { at: now, value });
    return value;
  }

  /** tokens.search behind a short normalized-query cache (see field comment). */
  private async searchTokensCached(query: string, limit: number): Promise<Token[]> {
    const key = `${query.toLowerCase()}|${limit}`;
    const now = Date.now();
    const hit = this.tokenSearchCache.get(key);
    if (hit && now - hit.at < this.tokenSearchTtlMs) return hit.value;
    const value = await this.tokens.search(query, limit);
    if (this.tokenSearchCache.size >= this.tokenSearchCacheMax) {
      for (const [k, v] of this.tokenSearchCache) {
        if (now - v.at >= this.tokenSearchTtlMs) this.tokenSearchCache.delete(k);
      }
      if (this.tokenSearchCache.size >= this.tokenSearchCacheMax) {
        const oldest = this.tokenSearchCache.keys().next().value;
        if (oldest !== undefined) this.tokenSearchCache.delete(oldest);
      }
    }
    this.tokenSearchCache.set(key, { at: now, value });
    return value;
  }

  private blockSummary(b: import("../types").StoredBlock) {
    return {
      number: b.number,
      hash: b.hash,
      ts: b.ts,
      txCount: b.txCount,
      gasUsed: b.gasUsed,
      gasLimit: b.gasLimit,
      baseFee: b.baseFee,
      nativeValue: b.nativeValue,
      tokenTransferCount: b.tokenTransferCount,
      contractDeployments: b.contractDeployments,
      failedTxCount: b.failedTxCount,
      miner: b.miner,
    };
  }

  private txSummary(t: import("../types").StoredTransaction) {
    return {
      hash: t.hash,
      blockNumber: t.blockNumber,
      ts: t.ts,
      from: t.from,
      to: t.to,
      createdContract: t.createdContract,
      value: t.value,
      fee: t.fee,
      status: t.status,
      methodName: t.methodName,
      methodSelector: t.methodSelector,
      category: t.category,
      tokenTransferCount: t.tokenTransferCount,
    };
  }

  private transferDto(t: StoredTokenTransfer) {
    return {
      txHash: t.txHash,
      logIndex: t.logIndex,
      blockNumber: t.blockNumber,
      ts: t.ts,
      token: t.token,
      from: t.from,
      to: t.to,
      amount: t.amount,
      decimals: t.decimals,
      symbol: t.symbol,
      name: t.name,
      isMint: Boolean(t.isMint),
      isBurn: Boolean(t.isBurn),
    };
  }

  private async entityRef(address: string) {
    const a = address.toLowerCase();
    const [entity, labels] = await Promise.all([this.labels.classify(a), this.labels.labelsFor(a)]);
    return {
      address: a,
      entityType: entity.type,
      displayName: entity.displayName,
      labels: labels.slice(0, 3).map((l) => ({ name: l.name, category: l.category, confidence: l.confidence })),
    };
  }

  private async graphNode(address: string, interactionCount?: number): Promise<GraphNode> {
    const a = address.toLowerCase();
    const [entity, labels, stat, riskLevel] = await Promise.all([
      this.labels.classify(a),
      this.labels.labelsFor(a),
      this.explorer.addresses.get(a),
      this.labels.riskLevel(a),
    ]);
    const token = await this.tokens.get(a);
    return {
      id: a,
      chainId: this.config.chainId,
      address: a,
      type: entity.type,
      label: labels[0]?.name ?? entity.displayName ?? undefined,
      symbol: token?.symbol,
      name: token?.name ?? entity.displayName ?? undefined,
      riskLevel,
      metrics: {
        transactionCount: stat ? stat.sentCount + stat.recvCount : undefined,
        interactionCount,
      },
    };
  }

  /**
   * Interaction strength (0..1). Documented weighting — NOT ownership proof.
   * Inputs: interaction frequency, recency, native value, bidirectionality, token overlap.
   */
  private strength(r: {
    src: string;
    dst: string;
    txCount: number;
    successCount: number;
    failCount: number;
    nativeValue: string;
    tokenTransferCount: number;
    firstTs: number;
    lastTs: number;
  }): number {
    const now = Math.floor(Date.now() / 1000);
    const freq = Math.log1p(r.txCount) / Math.log1p(1000);
    const ageDays = r.lastTs ? (now - r.lastTs) / 86400 : 365;
    const recency = clamp01(1 - ageDays / 180);
    let nativeReal: number;
    try {
      nativeReal = Number(BigInt(r.nativeValue || "0") / 10n ** 14n) / 1e4;
    } catch {
      nativeReal = 0;
    }
    const value = clamp01(Math.log1p(nativeReal) / Math.log1p(1000));
    const tokenOverlap = clamp01(Math.log1p(r.tokenTransferCount) / Math.log1p(100));
    const raw = 0.4 * freq + 0.25 * recency + 0.2 * value + 0.15 * tokenOverlap;
    return Math.round(clamp01(raw) * 1000) / 1000;
  }
}

function addBig(a: string, b: string): string {
  try {
    return (BigInt(a || "0") + BigInt(b || "0")).toString();
  } catch {
    return a || "0";
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
