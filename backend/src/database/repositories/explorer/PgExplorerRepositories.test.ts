import { describe, expect, it } from "vitest";

import { makeEnv } from "../../../test/kit";
import type { PgExecutor } from "../../PgDatabase";
import type { StoredTransaction } from "../../../types";
import { createPgExplorerRepositories } from "./PgExplorerRepositories";

/**
 * Characterization of the explorer read paths against a fake executor — no
 * Postgres runs here. Two kinds of pins:
 *
 *   1. SQL shape: the hot per-page-view queries must be single indexed probes
 *      (range aggregate for the overview 24h totals; two ordered LIMIT
 *      subqueries + UNION for the byAddress "all" variants; one ANY($1) batch
 *      for labels) — never OR predicates or per-item loops.
 *   2. Semantics: the exact captured Pg SQL, mechanically translated to SQLite
 *      dialect, is executed against a real in-memory database to prove UNION
 *      (not UNION ALL) collapses a self-transfer (from = to) that matches both
 *      branches into one row while preserving the newest-first ordering.
 */

function fakeRepos() {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const results: unknown[][] = [];
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      statements.push({ text, params: [...(params ?? [])] });
      const rows = (results.shift() ?? []) as T[];
      return { rows, rowCount: rows.length };
    },
  };
  const pg = {
    exec,
    withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec),
  };
  const repos = createPgExplorerRepositories(pg as never);
  return { statements, results, repos };
}

/**
 * Translate a captured Pg statement into SQLite dialect so the exact SQL can be
 * executed: SQLite rejects parenthesized compound-SELECT arms, so each becomes
 * a subquery (the in-repo idiom recentByWallet uses on its SQLite side), and
 * positional $N params become named @pN params.
 */
function pgToSqlite(text: string): string {
  return text.replace(/\((SELECT[^()]+)\)/g, "SELECT * FROM ($1)").replace(/\$(\d+)/g, "@p$1");
}

const ADDR = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

function storedTx(over: Partial<StoredTransaction>): StoredTransaction {
  return {
    hash: "0xtx",
    blockNumber: 1,
    blockHash: null,
    ts: 1000,
    txIndex: 0,
    from: ADDR,
    to: OTHER,
    createdContract: null,
    nonce: null,
    value: "0",
    gas: null,
    gasPrice: null,
    maxFee: null,
    maxPriorityFee: null,
    txType: null,
    input: "0x",
    methodSelector: null,
    methodName: null,
    status: 1,
    gasUsed: null,
    effectiveGasPrice: null,
    fee: null,
    logCount: 0,
    tokenTransferCount: 0,
    category: null,
    error: null,
    ...over,
  };
}

describe("PgBlockRepository.countsSince", () => {
  it("is one indexed range aggregate over blocks.ts", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ blocks: "3", tx: "10", tt: "5" }]);

    const out = await repos.blocks.countsSince(12345);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("FROM blocks WHERE ts >= $1");
    expect(statements[0].text).toContain("SUM(tx_count)");
    expect(statements[0].text).toContain("SUM(token_transfer_count)");
    expect(statements[0].params).toEqual([12345]);
    // NUMERIC sums arrive as strings when uncast — the mapping must yield numbers.
    expect(out).toEqual({ blocks: 3, txCount: 10, tokenTransferCount: 5 });
  });

  it("reports zeros (not NaN) for an empty result", async () => {
    const { repos } = fakeRepos();
    expect(await repos.blocks.countsSince(1)).toEqual({
      blocks: 0,
      txCount: 0,
      tokenTransferCount: 0,
    });
  });
});

describe("byAddress 'all' variants", () => {
  it("transactions: two ordered LIMIT probes joined by UNION, not an OR scan", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.byAddress(ADDR.toUpperCase(), "all", 25, 900);

    expect(statements).toHaveLength(1);
    const sql = statements[0].text;
    expect(sql).not.toContain("OR to_addr");
    // UNION (not ALL): a from = to self-transfer matches both branches.
    expect(sql).toContain("UNION");
    expect(sql).not.toContain("UNION ALL");
    expect(sql).toContain("WHERE from_addr=$1 AND block_number < $2 ORDER BY block_number DESC, tx_index DESC LIMIT $3");
    expect(sql).toContain("WHERE to_addr=$1 AND block_number < $2 ORDER BY block_number DESC, tx_index DESC LIMIT $3");
    // The outer sort re-merges the two probes under the original ordering.
    expect(sql).toContain(") u ORDER BY block_number DESC, tx_index DESC LIMIT $3");
    expect(statements[0].params).toEqual([ADDR, 900, 25]);
  });

  it("transactions: from/to directions stay single-index probes", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.byAddress(ADDR, "from", 10, 900);
    await repos.transactions.byAddress(ADDR, "to", 10, 900);
    for (const s of statements) {
      expect(s.text).not.toContain("UNION");
      expect(s.text).toContain("ORDER BY block_number DESC, tx_index DESC");
    }
  });

  it("token transfers: UNION of ordered probes with the log_index tiebreaker intact", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.byAddress(ADDR, 25, 900);

    const sql = statements[0].text;
    expect(sql).toContain("UNION");
    expect(sql).not.toContain("UNION ALL");
    expect(sql).not.toContain("OR to_addr");
    expect(sql).toContain("WHERE from_addr=$1 AND block_number < $2 ORDER BY block_number DESC, log_index DESC LIMIT $3");
    expect(sql).toContain("WHERE to_addr=$1 AND block_number < $2 ORDER BY block_number DESC, log_index DESC LIMIT $3");
    expect(sql).toContain(") u ORDER BY block_number DESC, log_index DESC LIMIT $3");
    expect(statements[0].params).toEqual([ADDR, 900, 25]);
  });

  it("native transfers: UNION of ordered probes, block_number ordering only", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nativeTransfers.byAddress(ADDR, 25, 900);

    const sql = statements[0].text;
    expect(sql).toContain("UNION");
    expect(sql).not.toContain("UNION ALL");
    expect(sql).not.toContain("OR to_addr");
    expect(sql).toContain("WHERE from_addr=$1 AND block_number < $2 ORDER BY block_number DESC LIMIT $3");
    expect(sql).toContain("WHERE to_addr=$1 AND block_number < $2 ORDER BY block_number DESC LIMIT $3");
    expect(sql).toContain(") u ORDER BY block_number DESC LIMIT $3");
    expect(statements[0].params).toEqual([ADDR, 900, 25]);
  });

  it("the exact captured SQL dedupes a self-transfer and keeps newest-first order", async () => {
    // Capture the Pg statement, then execute it (translated to SQLite dialect)
    // against a real database seeded with a from = to row: UNION must collapse
    // the row that both branches return into one.
    const { statements, repos } = fakeRepos();
    await repos.transactions.byAddress(ADDR, "all", 10, Number.MAX_SAFE_INTEGER);

    const env = makeEnv();
    await env.explorer.transactions.upsertMany([
      storedTx({ hash: "0xself", from: ADDR, to: ADDR, blockNumber: 1 }),
      storedTx({ hash: "0xout", from: ADDR, to: OTHER, blockNumber: 2 }),
    ]);
    const rows = env.db.db
      .prepare(pgToSqlite(statements[0].text))
      .all({ p1: ADDR, p2: Number.MAX_SAFE_INTEGER, p3: 10 }) as Array<{ hash: string }>;

    expect(rows.map((r) => r.hash)).toEqual(["0xout", "0xself"]);
  });
});

describe("PgLabelRepository.forAddresses", () => {
  const labelRow = (address: string, name: string, confidence: number) => ({
    id: 1,
    chain_id: 4663,
    address,
    name,
    category: "dex",
    source: "test",
    confidence,
    is_public: 1,
    origin: "automatic",
    evidence: null,
    created_at: 1,
    updated_at: 1,
  });

  it("fetches all addresses in one ANY($1) round trip and groups in JS", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([
      labelRow("0xaaa", "Router", 0.9),
      labelRow("0xbbb", "Pool", 0.8),
      labelRow("0xaaa", "Deployer", 0.7),
    ]);

    // Mixed case + duplicate in, lowercase + deduped param out.
    const out = await repos.labels.forAddresses(["0xAAA", "0xaaa", "0xBBB", "0xccc"]);

    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("WHERE address = ANY($1) AND is_public=1");
    expect(statements[0].params).toEqual([["0xaaa", "0xbbb", "0xccc"]]);
    // Per-address confidence DESC order survives the grouping.
    expect(out.get("0xaaa")?.map((l) => l.name)).toEqual(["Router", "Deployer"]);
    expect(out.get("0xbbb")?.map((l) => l.name)).toEqual(["Pool"]);
    // Label-less addresses are absent, as with the per-address lookups.
    expect(out.has("0xccc")).toBe(false);
  });

  it("skips the round trip entirely for an empty input", async () => {
    const { statements, repos } = fakeRepos();
    expect((await repos.labels.forAddresses([])).size).toBe(0);
    expect(statements).toHaveLength(0);
  });
});

describe("explorer retention prunes (Pg)", () => {
  it("bounds every table's delete via a ctid subselect with the ts cutoff and LIMIT", async () => {
    // The ExplorerPruner's chunk unit: each call must be ONE bounded DELETE
    // whose subquery seeks the table's ts index — never an unbounded
    // full-table DELETE that would hold locks against live ingest.
    const { statements, results, repos } = fakeRepos();
    results.push([{}, {}, {}]); // rowCount 3 — the drain loop's progress signal
    expect(await repos.logs.pruneOlderThanChunk(1_000, 50_000)).toBe(3);
    await repos.tokenTransfers.pruneOlderThanChunk(1_000, 50_000);
    await repos.nativeTransfers.pruneOlderThanChunk(1_000, 50_000);
    // Transactions get their own (longer) cutoff from the retention multiplier.
    await repos.transactions.pruneOlderThanChunk(2_000, 50_000);

    expect(statements).toHaveLength(4);
    for (const [i, table] of ["logs", "token_transfers", "native_transfers", "transactions"].entries()) {
      expect(statements[i].text).toContain(
        `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ts < $1 LIMIT $2)`,
      );
    }
    expect(statements.map((s) => s.params)).toEqual([
      [1_000, 50_000],
      [1_000, 50_000],
      [1_000, 50_000],
      [2_000, 50_000],
    ]);
  });
});
