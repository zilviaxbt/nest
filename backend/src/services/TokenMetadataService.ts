import type { Contracts } from "../chain";
import type { ILogger, ITokenRepository } from "../interfaces";
import { isDeterministicRevert } from "../rpc/HttpChainClient";
import type { Token } from "../types";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";
import { LogoResolver } from "./LogoResolver";

/**
 * How long an in-memory fallback token (metadata UNKNOWN after a transport
 * failure) is served before the next sighting triggers a fresh chain fetch.
 * Long enough not to hammer a struggling endpoint once per Swap on a hot
 * token, short enough that the token heals within a minute of RPC recovery.
 */
const UNRESOLVED_RETRY_TTL_MS = 60_000;
/** Hard cap on the unresolved cache — coldest (insertion-order) entry evicted. */
const UNRESOLVED_MAX = 10_000;

/**
 * True for a token row carrying the documented FALLBACK metadata shapes rather
 * than real on-chain values:
 *  - `name === address` / `symbol === address.slice(0, 8)` — this service's
 *    catch-path fallback.
 *  - shortened "0x1234…abcd" symbol/name — Contracts.getTokenMetadata's
 *    substitute when the contract will not answer symbol()/name().
 *
 * This is the cheap marker the low-cadence re-resolver keys off to heal rows
 * persisted during the era when TRANSIENT fetch failures were cached as
 * permanent facts. NOTE: rows from that era where only decimals() failed (real
 * symbol, silently defaulted decimals:18) carry NO marker; TokenMetadataSweep
 * re-reads decimals() for every decimals-18 row when an operator enables it.
 */
export function isFallbackTokenMetadata(token: Token): boolean {
  return isFallbackSymbol(token.address, token.symbol) || isFallbackName(token.address, token.name);
}

function shortForm(address: string): string {
  const addr = address.toLowerCase();
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/** `symbol` is one of the substitutes written for a token whose symbol() was not read. */
export function isFallbackSymbol(address: string, symbol: string): boolean {
  return symbol === address.toLowerCase().slice(0, 8) || symbol === shortForm(address);
}

/** `name` is one of the substitutes written for a token whose name() was not read. */
export function isFallbackName(address: string, name: string): boolean {
  return name === address.toLowerCase() || name === shortForm(address);
}

/**
 * Resolves ERC-20 token metadata (symbol/name/decimals) straight from the chain
 * and caches it in the database. Concurrent requests for the same token are
 * de-duplicated so we never issue redundant RPC calls.
 *
 * This is the on-chain replacement for third-party token metadata APIs.
 *
 * Failure policy (the 10^12 mispricing lesson): a DETERMINISTIC revert means
 * the contract genuinely lacks the metadata methods, so a documented fallback
 * (decimals 18) is persisted — that is a fact about the contract. A
 * TRANSPORT/RPC failure means the metadata is UNKNOWN: nothing is persisted,
 * an in-memory fallback with a TTL keeps indexing moving, and the token
 * re-resolves on a later sighting once the endpoint recovers.
 */
export class TokenMetadataService {
  private readonly logger: ILogger;
  private readonly pending = new Map<string, Promise<Token>>();
  private readonly logoResolver: LogoResolver;
  /**
   * Tokens whose metadata fetch failed for TRANSPORT reasons. Served from
   * memory (never persisted) until the TTL lapses, then refetched on the next
   * sighting. Insertion-ordered so the cap evicts the coldest entry.
   */
  private readonly unresolved = new Map<string, { token: Token; at: number }>();

  constructor(
    private readonly tokens: ITokenRepository,
    private readonly contracts: Contracts,
    dexscreener: DexscreenerLogoService | null,
    logger: ILogger,
  ) {
    this.logoResolver = new LogoResolver(contracts, dexscreener);
    this.logger = logger.child("token-metadata");
  }

  /** Return the token, fetching + persisting metadata on first sight. */
  public async ensure(address: string, block: number): Promise<Token> {
    const key = address.toLowerCase();

    // Metadata UNKNOWN after a transport failure: keep serving the in-memory
    // fallback inside the TTL (no chain hammering on every Swap of a hot
    // token), then fall through to a fresh fetch so the token can heal.
    const unresolved = this.unresolved.get(key);
    if (unresolved) {
      if (Date.now() - unresolved.at < UNRESOLVED_RETRY_TTL_MS) return unresolved.token;
      this.unresolved.delete(key);
    }

    const existing = await this.tokens.get(key);
    if (existing) return existing;

    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const promise = this.fetchAndStore(key, block).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  /**
   * Re-fetch metadata from chain for a token that is already persisted (used by
   * the low-cadence re-resolver for rows carrying fallback metadata). Upserts
   * the fresh values — the repository upsert keeps first_seen_block and any
   * existing logo — and returns the updated token. Transport failures reject so
   * the caller can leave the row for a later pass; a contract that still will
   * not answer re-persists the same documented fallback (idempotent).
   */
  public async refresh(token: Token): Promise<Token> {
    const meta = await this.contracts.getTokenMetadata(token.address);
    const updated: Token = {
      ...token,
      symbol: meta.symbol,
      name: meta.name,
      decimals: meta.decimals,
      totalSupply: meta.totalSupply,
    };
    await this.tokens.upsert(updated);
    return updated;
  }

  private async fetchAndStore(address: string, block: number): Promise<Token> {
    try {
      // Logos are cosmetic and have their own backfill/enrichment loops; a logo
      // hiccup must never block (or misclassify) a metadata persist.
      const [meta, logoUrl] = await Promise.all([
        this.contracts.getTokenMetadata(address),
        this.logoResolver.resolve(address).catch(() => ""),
      ]);
      const token: Token = {
        address,
        symbol: meta.symbol,
        name: meta.name,
        decimals: meta.decimals,
        totalSupply: meta.totalSupply,
        firstSeenBlock: block,
        logoUrl,
      };
      await this.tokens.upsert(token);
      this.unresolved.delete(address);
      this.logger.debug("Resolved token", { address, symbol: token.symbol, hasLogo: Boolean(logoUrl) });
      return token;
    } catch (err) {
      // Minimal record so indexing can proceed either way.
      const token: Token = {
        address,
        symbol: address.slice(0, 8),
        name: address,
        decimals: 18,
        totalSupply: "0",
        firstSeenBlock: block,
        logoUrl: "",
      };
      if (isDeterministicRevert(err)) {
        // The contract answered: it will not serve metadata. Persisting the
        // documented fallback is a fact about the contract, not a guess.
        await this.tokens.upsert(token);
        this.logger.warn("Token metadata reverted on-chain; stored documented fallback", {
          address,
          error: err instanceof Error ? err.message : String(err),
        });
        return token;
      }
      // Transport/RPC failure: the metadata is UNKNOWN. Do NOT persist — a
      // 6-decimal token stamped decimals:18 is mispriced by 10^12 with no
      // healing. Serve the fallback from memory and retry after the TTL.
      this.rememberUnresolved(address, token);
      this.logger.warn("Token metadata fetch failed (transport); not persisted — will retry", {
        address,
        retryInMs: UNRESOLVED_RETRY_TTL_MS,
        error: err instanceof Error ? err.message : String(err),
      });
      return token;
    }
  }

  /** Cache an unresolved fallback, evicting the coldest entry past the cap. */
  private rememberUnresolved(address: string, token: Token): void {
    this.unresolved.delete(address);
    this.unresolved.set(address, { token, at: Date.now() });
    if (this.unresolved.size > UNRESOLVED_MAX) {
      const oldest = this.unresolved.keys().next().value;
      if (oldest !== undefined) this.unresolved.delete(oldest);
    }
  }
}
