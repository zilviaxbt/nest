import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import type { Token } from "../../types";

interface TokenRow {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  total_supply: string;
  first_seen_block: number;
  logo_url: string | null;
}

function toToken(row: TokenRow): Token {
  return {
    address: row.address,
    symbol: row.symbol,
    name: row.name,
    decimals: row.decimals,
    totalSupply: row.total_supply ?? "0",
    firstSeenBlock: row.first_seen_block,
    logoUrl: row.logo_url,
  };
}

/** SQLite-backed token store. */
export class TokenRepository {
  private readonly upsertStmt: Statement;
  private readonly getStmt: Statement;
  private readonly listStmt: Statement;
  private readonly listAfterStmt: Statement;
  private readonly countStmt: Statement;
  private readonly searchStmt: Statement;
  private readonly listUncheckedLogosStmt: Statement;
  private readonly listEmptyLogosStmt: Statement;
  private readonly listEmptyLogosByVolumeStmt: Statement;
  private readonly logoEligibleOneStmt: Statement;
  private readonly markLogoCheckedStmt: Statement;
  private readonly listWithoutLogoStmt: Statement;
  private readonly updateLogoStmt: Statement;

  constructor(private readonly db: SqliteDatabase) {
    this.upsertStmt = db.prepare(`
      INSERT INTO tokens (address, symbol, name, decimals, total_supply, first_seen_block, logo_url)
      VALUES (@address, @symbol, @name, @decimals, @totalSupply, @firstSeenBlock, @logoUrl)
      ON CONFLICT(address) DO UPDATE SET
        symbol = excluded.symbol,
        name = excluded.name,
        decimals = excluded.decimals,
        total_supply = excluded.total_supply,
        logo_url = COALESCE(tokens.logo_url, excluded.logo_url)
    `);
    this.getStmt = db.prepare(`SELECT * FROM tokens WHERE address = ?`);
    this.listStmt = db.prepare(`SELECT * FROM tokens ORDER BY first_seen_block DESC LIMIT ?`);
    this.listAfterStmt = db.prepare(`SELECT * FROM tokens WHERE address > ? ORDER BY address LIMIT ?`);
    this.countStmt = db.prepare(`SELECT COUNT(*) AS c FROM tokens`);
    this.searchStmt = db.prepare(`
      SELECT * FROM tokens
      WHERE address = @exact
         OR address LIKE @like
         OR symbol LIKE @like
         OR name LIKE @like
      ORDER BY
        (symbol = @sym) DESC,
        (address = @exact) DESC,
        first_seen_block DESC
      LIMIT @limit
    `);
    this.listUncheckedLogosStmt = db.prepare(`
      SELECT * FROM tokens WHERE logo_url IS NULL ORDER BY first_seen_block DESC LIMIT ?
    `);
    this.listEmptyLogosStmt = db.prepare(`
      SELECT * FROM tokens
      WHERE logo_url = ''
        AND (logo_checked_at IS NULL OR logo_checked_at < ?)
      ORDER BY first_seen_block DESC LIMIT ?
    `);
    this.listEmptyLogosByVolumeStmt = db.prepare(`
      WITH active AS (
        SELECT addr, MAX(vol) AS vol FROM (
          SELECT lower(p.token0) AS addr, COALESCE(s.volume_usd, 0) AS vol
            FROM pair_stats_24h s JOIN pairs p ON p.address = s.pair
          UNION ALL
          SELECT lower(p.token1), COALESCE(s.volume_usd, 0)
            FROM pair_stats_24h s JOIN pairs p ON p.address = s.pair
        ) GROUP BY addr
      )
      SELECT t.* FROM tokens t
      JOIN active a ON a.addr = t.address
      WHERE (t.logo_url = '' OR t.logo_url IS NULL)
        AND (t.logo_checked_at IS NULL OR t.logo_checked_at < ?)
      ORDER BY a.vol DESC
      LIMIT ?
    `);
    this.logoEligibleOneStmt = db.prepare(`
      SELECT 1 FROM tokens
      WHERE address = ?
        AND (logo_url = '' OR logo_url IS NULL)
        AND (logo_checked_at IS NULL OR logo_checked_at < ?)
    `);
    this.markLogoCheckedStmt = db.prepare(
      `UPDATE tokens SET logo_checked_at = ? WHERE address = ?`,
    );
    this.listWithoutLogoStmt = db.prepare(`
      SELECT * FROM tokens WHERE logo_url IS NULL OR logo_url = ''
      ORDER BY first_seen_block DESC LIMIT ?
    `);
    this.updateLogoStmt = db.prepare(`UPDATE tokens SET logo_url = ? WHERE address = ?`);
  }

  public upsert(token: Token): void {
    this.upsertStmt.run({
      ...token,
      logoUrl: token.logoUrl ?? null,
    });
  }

  public get(address: string): Token | undefined {
    const row = this.getStmt.get(address.toLowerCase()) as TokenRow | undefined;
    return row ? toToken(row) : undefined;
  }

  public getMany(addresses: string[]): Map<string, Token> {
    const out = new Map<string, Token>();
    for (const addr of addresses) {
      const token = this.get(addr);
      if (token) out.set(token.address, token);
    }
    return out;
  }

  public list(limit = 1000): Token[] {
    return (this.listStmt.all(limit) as TokenRow[]).map(toToken);
  }

  public listAfter(afterAddress: string, limit: number): Token[] {
    return (this.listAfterStmt.all(afterAddress.toLowerCase(), limit) as TokenRow[]).map(toToken);
  }

  public count(): number {
    return (this.countStmt.get() as { c: number }).c;
  }

  public search(query: string, limit: number): Token[] {
    const q = query.trim().toLowerCase();
    const rows = this.searchStmt.all({
      exact: q,
      like: `%${q}%`,
      sym: q,
      limit,
    }) as TokenRow[];
    return rows.map(toToken);
  }

  /** Tokens whose on-chain logo has not been resolved yet. */
  public listUncheckedLogos(limit: number): Token[] {
    return (this.listUncheckedLogosStmt.all(limit) as TokenRow[]).map(toToken);
  }

  /** Tokens checked on-chain but with no logo URL stored; `checkedBefore`
   * (epoch seconds) excludes fresher DexScreener attempts — see IRepositories. */
  public listEmptyLogos(limit: number, checkedBefore?: number): Token[] {
    return (
      this.listEmptyLogosStmt.all(checkedBefore ?? Number.MAX_SAFE_INTEGER, limit) as TokenRow[]
    ).map(toToken);
  }

  /** Priority lane: same eligibility as listEmptyLogos, best 24h volume first. */
  public listEmptyLogosByVolume(limit: number, checkedBefore?: number): Token[] {
    return (
      this.listEmptyLogosByVolumeStmt.all(
        checkedBefore ?? Number.MAX_SAFE_INTEGER,
        limit,
      ) as TokenRow[]
    ).map(toToken);
  }

  /** Of `addresses`: still logo-less and not negative-cached fresher than the cutoff. */
  public filterLogoEligible(addresses: string[], checkedBefore?: number): string[] {
    const cutoff = checkedBefore ?? Number.MAX_SAFE_INTEGER;
    return addresses
      .map((a) => a.toLowerCase())
      .filter((a) => this.logoEligibleOneStmt.get(a, cutoff) !== undefined);
  }

  /** Stamp a DexScreener attempt (hit or definitive miss). */
  public markLogoChecked(addresses: string[], checkedAt: number): void {
    const run = this.db.transaction((addrs: string[]) => {
      for (const addr of addrs) this.markLogoCheckedStmt.run(checkedAt, addr.toLowerCase());
    });
    run(addresses);
  }

  /** Tokens without any resolved logo (unchecked or empty). */
  public listWithoutLogo(limit: number): Token[] {
    return (this.listWithoutLogoStmt.all(limit) as TokenRow[]).map(toToken);
  }

  /** Persist a resolved logo URL, or "" when the token has no on-chain logo(). */
  public updateLogo(address: string, logoUrl: string): void {
    this.updateLogoStmt.run(logoUrl, address.toLowerCase());
  }
}
