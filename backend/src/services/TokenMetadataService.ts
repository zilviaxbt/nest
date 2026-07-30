import type { Contracts } from "../chain";
import type { ILogger, ITokenRepository } from "../interfaces";
import type { Token } from "../types";
import type { DexscreenerLogoService } from "./DexscreenerLogoService";
import { LogoResolver } from "./LogoResolver";

/**
 * Resolves ERC-20 token metadata (symbol/name/decimals) straight from the chain
 * and caches it in the database. Concurrent requests for the same token are
 * de-duplicated so we never issue redundant RPC calls.
 *
 * This is the on-chain replacement for third-party token metadata APIs.
 */
export class TokenMetadataService {
  private readonly logger: ILogger;
  private readonly pending = new Map<string, Promise<Token>>();
  private readonly logoResolver: LogoResolver;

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

    const existing = await this.tokens.get(key);
    if (existing) return existing;

    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const promise = this.fetchAndStore(key, block).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  private async fetchAndStore(address: string, block: number): Promise<Token> {
    try {
      const [meta, logoUrl] = await Promise.all([
        this.contracts.getTokenMetadata(address),
        this.logoResolver.resolve(address),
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
      this.logger.debug("Resolved token", { address, symbol: token.symbol, hasLogo: Boolean(logoUrl) });
      return token;
    } catch (err) {
      // Fall back to a minimal record so indexing can proceed.
      const token: Token = {
        address,
        symbol: address.slice(0, 8),
        name: address,
        decimals: 18,
        totalSupply: "0",
        firstSeenBlock: block,
        logoUrl: "",
      };
      await this.tokens.upsert(token);
      this.logger.warn("Token metadata fetch failed; stored fallback", {
        address,
        error: err instanceof Error ? err.message : String(err),
      });
      return token;
    }
  }
}
