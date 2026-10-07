import { describe, expect, it } from "vitest";

import { makeEnv } from "../../../test/kit";
import type { PgExecutor } from "../../PgDatabase";
import type {
  AddressRelationship,
  StoredLog,
  StoredNativeTransfer,
  StoredNft1155Transfer,
  StoredNftTransfer,
  StoredTokenTransfer,
  StoredTransaction,
} from "../../../types";
import { LIVE_CHILDREN_SQL } from "../pgCatalog";
import { BalanceDeltaAccumulator } from "./balanceDeltas";
import { createPgExplorerRepositories, mergeCreationsByAddress } from "./PgExplorerRepositories";
import {
  META_EXPLORER_PRUNE_ENABLED,
  META_EXPLORER_RETENTION_FLOORS,
  META_EXPLORER_STORAGE_FLOORS,
  parseRetentionFloors,
  ZERO_TABLE_NUMBERS,
} from "./retentionFloors";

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

/**
 * `meta` answers the one-statement meta reads the retention floors use
 * (readers' floor cache, writers' readForWrite): those go to `metaReads`, not
 * `statements`, and never consume a queued `results` entry, so the SQL pins
 * below see only the statements they are about. Empty `meta` = no floors.
 */
function fakeRepos(initialMeta: Record<string, string> = {}, options?: { retentionFloorTtlMs?: number }) {
  const meta: Record<string, string> = { ...initialMeta };
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const metaReads: Array<{ text: string; params: unknown[] }> = [];
  const results: unknown[][] = [];
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      if (text === META_KEYS_SQL) {
        metaReads.push({ text, params: [...(params ?? [])] });
        const keys = (params?.[0] ?? []) as string[];
        const rows = keys.filter((k) => meta[k] !== undefined).map((k) => ({ key: k, value: meta[k] })) as T[];
        return { rows, rowCount: rows.length };
      }
      statements.push({ text, params: [...(params ?? [])] });
      const rows = (results.shift() ?? []) as T[];
      return { rows, rowCount: rows.length };
    },
  };
  const pg = {
    exec,
    withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec),
  };
  const repos = createPgExplorerRepositories(pg as never, options);
  return { statements, results, repos, metaReads, meta };
}

/** The meta read every retention-floor reader and writer issues. */
const META_KEYS_SQL = "SELECT key, value FROM meta WHERE key = ANY($1::text[])";

/**
 * Translate a captured Pg statement into SQLite dialect so the exact SQL can be
 * executed: SQLite rejects parenthesized compound-SELECT arms, so each becomes
 * a subquery (the in-repo idiom recentByWallet uses on its SQLite side), and
 * positional $N params become named @pN params.
 */
function pgToSqlite(text: string): string {
  return text.replace(/\((SELECT[\s\S]+?LIMIT \$\d+)\)/g, "SELECT * FROM ($1)").replace(/\$(\d+)/g, "@p$1");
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
    // Both probes carry the retention floor ($5, Plan A PR-2), so neither
    // spends its LIMIT on rows below it, and the cursor's block bound ($2),
    // because the row comparison alone prunes no partition.
    expect(sql).toContain(
      "WHERE from_addr=$1 AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $4",
    );
    expect(sql).toContain(
      "WHERE to_addr=$1 AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $4",
    );
    // The outer sort re-merges the two probes under the original ordering.
    expect(sql).toContain(") u ORDER BY block_number DESC, tx_index DESC LIMIT $4");
    expect(statements[0].params).toEqual([ADDR, 900, 0, 25, 0]);
  });

  it("transactions: from/to directions stay single-index probes", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.byAddress(ADDR, "from", 10, 900);
    await repos.transactions.byAddress(ADDR, "to", 10, 900);
    expect(statements).toHaveLength(2);
    for (const s of statements) {
      expect(s.text).not.toContain("UNION");
      expect(s.text).toContain(
        "AND (block_number, tx_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, tx_index DESC",
      );
      expect(s.params).toEqual([ADDR, 900, 0, 10, 0]);
    }
  });

  it("token transfers: UNION of ordered probes with the log_index tiebreaker intact", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.byAddress(ADDR, 25, 900);

    const sql = statements[0].text;
    expect(sql).toContain("UNION");
    expect(sql).not.toContain("UNION ALL");
    expect(sql).not.toContain("OR to_addr");
    // The (block, logIndex) cursor without a row comparison (see the repository).
    expect(sql).toContain(
      "WHERE from_addr=$1 AND block_number <= $2 AND NOT (block_number = $2 AND log_index >= $3) AND block_number >= $5 ORDER BY block_number DESC, log_index DESC LIMIT $4",
    );
    expect(sql).toContain(
      "WHERE to_addr=$1 AND block_number <= $2 AND NOT (block_number = $2 AND log_index >= $3) AND block_number >= $5 ORDER BY block_number DESC, log_index DESC LIMIT $4",
    );
    expect(sql).not.toContain("(block_number, log_index) <");
    expect(sql).toContain(") u ORDER BY block_number DESC, log_index DESC LIMIT $4");
    expect(statements[0].params).toEqual([ADDR, 900, 0, 25, 0]);
  });

  it("native transfers have no byAddress: it had no caller, and its two indexes are dead weight", () => {
    // Deleted in Explorer Plan A PR-1 (with the SQLite adapter line), so the
    // partitioned leaves never need idx_nt_from_block / idx_nt_to_block.
    const { repos } = fakeRepos();
    expect("byAddress" in repos.nativeTransfers).toBe(false);
    expect("byAddress" in makeEnv().explorer.nativeTransfers).toBe(false);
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
    const run = (floor: number) =>
      (
        env.db.db
          .prepare(pgToSqlite(statements[0].text))
          .all({ p1: ADDR, p2: Number.MAX_SAFE_INTEGER, p3: 0, p4: 10, p5: floor }) as Array<{ hash: string }>
      ).map((r) => r.hash);

    expect(run(0)).toEqual(["0xout", "0xself"]);
    // The floor cuts both branches: the self-transfer at block 1 is below 2.
    expect(run(2)).toEqual(["0xout"]);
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

describe("PgTokenTransferRepository rows, balance deltas and the delta floor (Plan A PR-0)", () => {
  const transfer = (txHash: string, ts: number): StoredTokenTransfer => ({
    chainId: 0,
    txHash,
    logIndex: 0,
    blockNumber: ts,
    ts,
    token: "0xtok",
    from: "0xf",
    to: "0xt",
    amount: "5",
    decimals: null,
    symbol: null,
    name: null,
    isMint: 0,
    isBurn: 0,
  });
  const norm = (s: string) => s.replace(/\s+/g, " ");

  it("insertMany stores rows only: insert-if-absent, nothing read back, no meta read, no balance write", async () => {
    // The delta used to ride this statement's RETURNING, gated on
    // balances:covered_from — which dropped the deltas of a late heal whose
    // ts had fallen below the line. Rows are unchanged; deltas moved out.
    // The conflict clause is targetless since Plan A PR-1 (see that suite).
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.insertMany([transfer("0xa", 50), transfer("0xb", 500)]);

    expect(statements).toHaveLength(1);
    const sql = norm(statements[0].text);
    expect(sql).toContain("INSERT INTO token_transfers");
    expect(sql).toMatch(/ ON CONFLICT DO NOTHING$/);
    expect(sql).not.toContain("RETURNING");
    expect(statements.some((s) => s.text.includes("meta") || s.text.includes("token_balances"))).toBe(false);
    // 14 columns per row, in the stored column order.
    expect(statements[0].params).toHaveLength(28);
    expect(statements[0].params.slice(0, 5)).toEqual([0, "0xa", 0, 50, 50]);
  });

  it("insertMany issues nothing for an empty batch", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.insertMany([]);
    expect(statements).toHaveLength(0);
  });

  it("applyBalanceDeltas is one additive upsert, merged per key, sorted, exact as a decimal string", async () => {
    const { statements, repos } = fakeRepos();
    const big = 123456789012345678901234567890n; // past a double's ~15 digits
    await repos.tokenTransfers.applyBalanceDeltas([
      { token: "0xtok", address: "0xt", delta: big },
      { token: "0xtok", address: "0xf", delta: -7n },
      { token: "0xtok", address: "0xt", delta: 3n }, // same key: merged, never sent twice
    ]);

    expect(statements).toHaveLength(1);
    expect(norm(statements[0].text)).toContain(
      "INSERT INTO token_balances (token, address, balance) VALUES ($1,$2,$3), ($4,$5,$6) " +
        "ON CONFLICT(token, address) DO UPDATE SET balance = token_balances.balance + excluded.balance",
    );
    expect(statements[0].params).toEqual(["0xtok", "0xf", "-7", "0xtok", "0xt", (big + 3n).toString()]);
  });

  it("applyBalanceDeltas issues nothing for an empty batch", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.applyBalanceDeltas([]);
    expect(statements).toHaveLength(0);
  });

  it("seedDeltaFloor stores the floor only when absent, in one insert-if-absent statement", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ value: "76520462" }]); // RETURNING: this call stored it

    expect(await repos.tokenTransfers.seedDeltaFloor(76_520_462)).toEqual({ block: 76_520_462, seeded: true });
    expect(statements).toHaveLength(1);
    expect(norm(statements[0].text)).toBe(
      "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING value",
    );
    expect(statements[0].params).toEqual(["explorer:delta_floor_block", "76520462"]);
  });

  it("seedDeltaFloor never moves a stored floor: it reports the one already there", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([]); // DO NOTHING: a floor was already stored (or a concurrent seeder won)
    results.push([{ value: "76000000" }]);

    expect(await repos.tokenTransfers.seedDeltaFloor(77_000_000)).toEqual({ block: 76_000_000, seeded: false });
    expect(statements).toHaveLength(2);
    // A separate statement, so its snapshot sees a winner that committed meanwhile.
    expect(norm(statements[1].text)).toBe("SELECT value FROM meta WHERE key=$1");
    expect(statements[1].params).toEqual(["explorer:delta_floor_block"]);
  });

  it("seedDeltaFloor refuses a value that is not a block number, before touching the database", async () => {
    const { statements, repos } = fakeRepos();
    await expect(repos.tokenTransfers.seedDeltaFloor(-1)).rejects.toThrow(/refusing to seed/);
    await expect(repos.tokenTransfers.seedDeltaFloor(1.5)).rejects.toThrow(/refusing to seed/);
    expect(statements).toHaveLength(0);
  });

  it("seedDeltaFloor surfaces a corrupt stored floor instead of guessing", async () => {
    const { results, repos } = fakeRepos();
    results.push([]);
    results.push([{ value: "not-a-block" }]);
    await expect(repos.tokenTransfers.seedDeltaFloor(76_000_000)).rejects.toThrow(/not a block number/);
  });

  it("firstBlockInRange is one ordered LIMIT 1 seek over the window, read back as a number", async () => {
    // The delta floor seed's walk over owed ranges: a 1.2M-block window must
    // cost one idx_tt_block seek, never a scan of the rows it holds.
    const { statements, results, repos } = fakeRepos();
    results.push([{ block_number: "76600150" }]);
    results.push([]);

    expect(await repos.tokenTransfers.firstBlockInRange(76_600_000, 77_800_000)).toBe(76_600_150);
    expect(await repos.tokenTransfers.firstBlockInRange(76_600_151, 77_800_000)).toBeNull();
    expect(norm(statements[0].text)).toBe(
      "SELECT block_number FROM token_transfers WHERE block_number BETWEEN $1 AND $2 ORDER BY block_number ASC LIMIT 1",
    );
    expect(statements.map((s) => s.params)).toEqual([
      [76_600_000, 77_800_000],
      [76_600_151, 77_800_000],
    ]);
  });
});

describe("PgBlockRepository.upsertMany novelty gate", () => {
  const storedBlock = (n: number) => ({
    number: n,
    hash: `0xb${n}`,
    parentHash: null,
    ts: 5_000 + n,
    miner: null,
    gasUsed: "0",
    gasLimit: "0",
    baseFee: null,
    txCount: 0,
    nativeValue: "0",
    tokenTransferCount: 0,
    contractDeployments: 0,
    failedTxCount: 0,
    indexedAt: 1,
  });

  it("reports only genuinely-new numbers and refreshes just the conflicted subset", async () => {
    // Additive address_stats deltas key off this novelty report — a block whose
    // row already existed had its counters applied by the inserting transaction.
    const { statements, results, repos } = fakeRepos();
    results.push([{ number: 100 }]); // DO NOTHING + RETURNING: only 100 was new
    results.push([]); // the refresh statement returns nothing

    const novel = await repos.blocks.upsertMany([storedBlock(100), storedBlock(101)]);

    expect(novel).toEqual([100]);
    expect(statements[0].text).toContain("INSERT INTO blocks");
    expect(statements[0].text).toContain("ON CONFLICT(number) DO NOTHING");
    expect(statements[0].text).toContain("RETURNING number");
    // Only the already-present block rides the DO UPDATE refresh (receipt-
    // fidelity fields still heal on re-ingest).
    expect(statements[1].text).toContain("ON CONFLICT(number) DO UPDATE");
    expect(statements[1].params).toContain(101);
    expect(statements[1].params).not.toContain(100);
  });

  it("issues no refresh at all when every block is new (the hot live path)", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ number: 100 }, { number: 101 }]);

    const novel = await repos.blocks.upsertMany([storedBlock(100), storedBlock(101)]);

    expect(novel).toEqual([100, 101]);
    expect(statements).toHaveLength(1);
  });
});

describe("PgBlockRepository.minNumberSince", () => {
  it("is an ordered LIMIT 1 seek on blocks.ts, not a MIN() aggregate", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ n: "123" }]);

    expect(await repos.blocks.minNumberSince(999)).toBe(123);
    expect(statements[0].text).toContain("FROM blocks WHERE ts >= $1 ORDER BY ts ASC LIMIT 1");
    expect(statements[0].text).not.toContain("MIN(");
    expect(statements[0].params).toEqual([999]);
  });

  it("returns null when nothing is at or after the cutoff", async () => {
    const { repos } = fakeRepos();
    expect(await repos.blocks.minNumberSince(999)).toBeNull();
  });
});

describe("PgTokenTransferRepository.topHolders", () => {
  it("passes NUMERIC balances through as strings — no float round-trip", async () => {
    // walletTokens' idiom: node-pg hands NUMERIC back as a string; a raw
    // uint256 balance (~19+ digits) does not survive Number()/Math.round().
    const big = "123456789012345678901234567890";
    const { statements, results, repos } = fakeRepos();
    results.push([{ address: "0xwhale", balance: big }]);

    const out = await repos.tokenTransfers.topHolders("0xTOK", 10);

    expect(statements[0].text).toContain("balance::text AS balance");
    expect(out).toEqual([{ address: "0xwhale", balance: big }]);
  });
});

describe("explorer retention prunes (Pg)", () => {
  const RELKIND = "SELECT relkind::text AS kind FROM pg_class WHERE oid = to_regclass($1)";

  it("bounds every table's delete via a ctid subselect with the ts cutoff and LIMIT, on the table ONLY", async () => {
    // The ExplorerPruner's chunk unit: each call must be ONE bounded DELETE
    // whose subquery seeks the table's ts index — never an unbounded
    // full-table DELETE that would hold locks against live ingest. Since Plan
    // A PR-1 it is preceded by a relkind read and names ONLY the table: ctids
    // are unique per relation, so through a partitioned parent a ctid list
    // would match rows in every partition.
    const { statements, results, repos } = fakeRepos();
    const plainChunk = (deleted: number) => {
      results.push([{ kind: "r" }]);
      results.push(Array.from({ length: deleted }, () => ({}))); // rowCount — the drain loop's progress signal
    };
    plainChunk(3);
    expect(await repos.logs.pruneOlderThanChunk(1_000, 50_000)).toBe(3);
    plainChunk(0);
    await repos.tokenTransfers.pruneOlderThanChunk(1_000, 50_000);
    plainChunk(0);
    await repos.nativeTransfers.pruneOlderThanChunk(1_000, 50_000);
    // Transactions get their own (longer) cutoff from the retention multiplier.
    plainChunk(0);
    await repos.transactions.pruneOlderThanChunk(2_000, 50_000);

    expect(statements).toHaveLength(8);
    for (const [i, table] of ["logs", "token_transfers", "native_transfers", "transactions"].entries()) {
      expect(statements[2 * i]).toEqual({ text: RELKIND, params: [`public.${table}`] });
      expect(statements[2 * i + 1].text).toBe(
        `DELETE FROM ONLY public.${table} WHERE ctid IN (SELECT ctid FROM ONLY public.${table} WHERE ts < $1 LIMIT $2)`,
      );
    }
    expect(statements.filter((_, i) => i % 2 === 1).map((s) => s.params)).toEqual([
      [1_000, 50_000],
      [1_000, 50_000],
      [1_000, 50_000],
      [2_000, 50_000],
    ]);
  });

  it("a partitioned table deletes nothing and reports 0, which the drain reads as drained", async () => {
    // Retention there is the retirement of whole partitions (Plan A PR-3).
    const { statements, results, repos } = fakeRepos();
    for (const prune of [
      () => repos.logs.pruneOlderThanChunk(1_000, 50_000),
      () => repos.tokenTransfers.pruneOlderThanChunk(1_000, 50_000),
      () => repos.nativeTransfers.pruneOlderThanChunk(1_000, 50_000),
      () => repos.transactions.pruneOlderThanChunk(2_000, 50_000),
    ]) {
      results.push([{ kind: "p" }]);
      expect(await prune()).toBe(0);
    }
    expect(statements.map((s) => s.text)).toEqual([RELKIND, RELKIND, RELKIND, RELKIND]);
  });

  it("refuses a table that is missing or of another kind instead of reporting it drained", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([]); // to_regclass found nothing
    await expect(repos.logs.pruneOlderThanChunk(1_000, 10)).rejects.toThrow("public.logs is missing");
    results.push([{ kind: "v" }]);
    await expect(repos.transactions.pruneOlderThanChunk(1_000, 10)).rejects.toThrow("relkind 'v'");
    expect(statements.some((s) => s.text.startsWith("DELETE"))).toBe(false);
  });
});

describe("conflict-key ordering (deadlock guard)", () => {
  // Two concurrent transactions (gap-heal replay vs the live tail) upserting an
  // overlapping key set deadlock when their VALUES lists order shared keys
  // differently. Feed each aggregated-delta write its input in DESCENDING key
  // order and assert the captured VALUES params come out ASCENDING — the
  // shared total order sortByConflictKey imposes.
  const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const W1 = "0x0100000000000000000000000000000000000001";
  const W2 = "0x0200000000000000000000000000000000000002";
  const W3 = "0x0300000000000000000000000000000000000003";
  const ZERO = "0x0000000000000000000000000000000000000000";

  const erc20 = (token: string, to: string, amount: string): StoredTokenTransfer => ({
    chainId: 4663, txHash: "0xt" + token.slice(2, 6), logIndex: 0, blockNumber: 1, ts: 100,
    token, from: W3, to, amount, decimals: 18, symbol: null, name: null, isMint: 0, isBurn: 0,
  });

  it("token_balances deltas arrive sorted by (token, address)", async () => {
    const { statements, repos } = fakeRepos();
    // Accumulated in decode order — deliberately token B first.
    const acc = new BalanceDeltaAccumulator();
    acc.addTransfer(erc20(B, W2, "5"));
    acc.addTransfer(erc20(A, W1, "7"));
    // Even an unsorted caller array is put in key order by the writer.
    await repos.tokenTransfers.applyBalanceDeltas([...acc.toSortedArray()].reverse());
    const bal = statements.find((s) => s.text.includes("INSERT INTO token_balances"));
    // 3 params/row; ascending (token, address) — recipients sort before W3.
    expect(bal!.params).toEqual([A, W1, "7", A, W3, "-7", B, W2, "5", B, W3, "-5"]);
  });

  it("address touches arrive sorted by lowercased address", async () => {
    const { statements, repos } = fakeRepos();
    await repos.addresses.touchMany([
      { address: B.toUpperCase(), ts: 2, block: 2 },
      { address: A, ts: 1, block: 1 },
    ]);
    expect(statements).toHaveLength(1);
    expect(statements[0].params[0]).toBe(A); // 9 params per row
    expect(statements[0].params[9]).toBe(B.toLowerCase());
  });

  it("relationship deltas arrive sorted by (src, dst)", async () => {
    const { statements, repos } = fakeRepos();
    const rel = (src: string, dst: string): AddressRelationship => ({
      src, dst, firstTs: 1, lastTs: 2, txCount: 1, successCount: 1, failCount: 0,
      nativeValue: "0", tokenTransferCount: 0, contractCalls: 0,
    });
    await repos.relationships.applyDeltas([rel(B, W1), rel(A, W2)]);
    expect(statements[0].params[0]).toBe(A); // 10 params per row
    expect(statements[0].params[10]).toBe(B);
  });

  it("nft ownership rows arrive sorted by (contract, token_id)", async () => {
    const { statements, repos } = fakeRepos();
    const nft = (contract: string, tokenId: string): StoredNftTransfer => ({
      txHash: "0xn", logIndex: 1, blockNumber: 1, ts: 1, contract, tokenId, from: ZERO, to: W1,
    });
    await repos.nft.upsertTransfers([nft(B, "2"), nft(A, "1")]);
    const tokens = statements.find((s) => s.text.includes("INSERT INTO nft_tokens"));
    expect(tokens!.params[0]).toBe(A); // 6 params per row
    expect(tokens!.params[6]).toBe(B);
  });

  it("1155 balance deltas arrive sorted by (contract, token_id, owner)", async () => {
    const { statements, results, repos } = fakeRepos();
    const t1155 = (contract: string, logIndex: number): StoredNft1155Transfer => ({
      txHash: "0xm", logIndex, transferIndex: 0, blockNumber: 1, ts: 1, contract,
      tokenId: "1", from: ZERO, to: W1, amount: "2", // mint: one delta per leg
    });
    // RETURNING keys for the transfer insert — both legs genuinely new.
    results.push([
      { tx_hash: "0xm", log_index: 1, transfer_index: 0 },
      { tx_hash: "0xm", log_index: 2, transfer_index: 0 },
    ]);
    await repos.nft.upsert1155Transfers([t1155(B, 1), t1155(A, 2)]);
    const bal = statements.find((s) => s.text.includes("INSERT INTO nft_1155_balances"));
    expect(bal!.params[0]).toBe(A); // 7 params per row
    expect(bal!.params[7]).toBe(B);
  });
});

describe("PgNftMarketRepository stats reads (2026-10-02 index paths)", () => {
  const flat = (s: string) => s.replace(/\s+/g, " ");

  it("orders every tape read by ts first, so (contract, ts) can serve it", async () => {
    // Block-led ORDER BY let the planner walk idx_nft_sales_block across the
    // whole 22M-row tape filtering on contract: 2.7s / 10.4s mean in prod.
    const { statements, repos } = fakeRepos();
    await repos.nftMarket.salesByContractSince(ADDR, 100, 50);
    await repos.nftMarket.salesByContract(ADDR, 25);
    await repos.nftMarket.salesByContract(ADDR, 25, { block: 900, logIndex: 3, fillIndex: 0 });
    const [since, first, paged] = statements.map((s) => flat(s.text));
    expect(since).toContain("ORDER BY ts ASC, block_number ASC, log_index ASC, fill_index ASC");
    expect(first).toContain("ORDER BY ts DESC, block_number DESC, log_index DESC, fill_index DESC");
    expect(paged).toContain("ORDER BY ts DESC, block_number DESC, log_index DESC, fill_index DESC");
    // The cursor carries no ts: bounded by the first sale at or above its block.
    expect(paged).toContain(
      "ts <= COALESCE( (SELECT ts FROM nft_sales WHERE block_number >= $2 ORDER BY block_number ASC LIMIT 1),",
    );
    expect(paged).toContain("(block_number, log_index, fill_index) < ($2, $3, $4)");
    expect(statements[2].params).toEqual([ADDR, 900, 3, 0, 25]);
  });

  it("splits new rows into trade and mint-only collections by block", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([
      { contract: ADDR, trade: true, b: "120" },
      { contract: OTHER, trade: false, b: "131" },
    ]);
    expect(await repos.nftMarket.contractsWithSalesAboveBlock(100)).toEqual({
      trade: [ADDR],
      mintOnly: [OTHER],
      maxBlock: 131,
    });
    expect(flat(statements[0].text)).toContain("WHERE block_number > $1 GROUP BY contract");
    expect(statements[0].params).toEqual([100]);
  });

  it("finds window-edge crossings among trades only", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nftMarket.contractsWithTradesInTsRange(10, 70);
    expect(flat(statements[0].text)).toContain("WHERE ts >= $1 AND ts < $2 AND kind <> 'mint'");
  });
});

describe("PgExplorerGapRepository.summary", () => {
  it("adds the owed span to the count and block total in the same aggregate", async () => {
    const { statements, results, repos } = fakeRepos();
    // node-pg hands COUNT/SUM back as strings; the 2026-09-30 healer range.
    results.push([{ ranges: "1", blocks: "5009189", oldest_from: "71852407", newest_to: "76861595" }]);
    expect(await repos.gaps.summary()).toEqual({
      ranges: 1,
      blocks: 5_009_189,
      oldestFrom: 71_852_407,
      newestTo: 76_861_595,
    });
    expect(statements).toHaveLength(1);
    const sql = statements[0].text.replace(/\s+/g, " ");
    expect(sql).toContain("MIN(from_block) AS oldest_from");
    expect(sql).toContain("MAX(to_block) AS newest_to");
    expect(sql).toContain("FROM explorer_gaps");
  });

  it("reports nothing owed as zeros and null bounds", async () => {
    const { results, repos } = fakeRepos();
    results.push([{ ranges: "0", blocks: "0", oldest_from: null, newest_to: null }]);
    expect(await repos.gaps.summary()).toEqual({ ranges: 0, blocks: 0, oldestFrom: null, newestTo: null });
    expect(await repos.gaps.summary()).toEqual({ ranges: 0, blocks: 0, oldestFrom: null, newestTo: null });
  });
});

describe("PgContractCreationRepository.upsertMany with a repeated address (2026-10-05 stuck window)", () => {
  const ADDR_C = "0xcccc000000000000000000000000000000000000";
  const first = {
    address: ADDR_C, creator: "0xaaaa000000000000000000000000000000000000", txHash: "0xtx1",
    blockNumber: 80_694_760, ts: 1_791_190_000, bytecodeHash: null, isProxy: 0, implementation: null,
  };
  const other = {
    address: "0xdddd000000000000000000000000000000000000", creator: "0xbbbb000000000000000000000000000000000000",
    txHash: "0xtx2", blockNumber: 80_694_761, ts: 1_791_190_001, bytecodeHash: null, isProxy: 0, implementation: null,
  };
  const again = {
    address: ADDR_C, creator: "0xeeee000000000000000000000000000000000000",
    txHash: "0xtx3", blockNumber: 80_694_790, ts: 1_791_190_030, bytecodeHash: "0xhash", isProxy: 1, implementation: "0xim",
  };

  it("folds the duplicate into ONE row per address so the statement cannot hit a key twice", async () => {
    const { statements, repos } = fakeRepos();
    await repos.contractCreations.upsertMany([first, other, again]);
    const ins = statements.filter((s) => s.text.includes("INSERT INTO contract_creations"));
    expect(ins).toHaveLength(1);
    expect(ins[0].params).toHaveLength(16); // two rows × eight columns, not three
    // First-seen order, identity from the FIRST creation, resolution from the later one.
    expect(ins[0].params.slice(0, 8)).toEqual([
      ADDR_C, first.creator, "0xtx1", 80_694_760, 1_791_190_000, "0xhash", 1, "0xim",
    ]);
    expect(ins[0].params[8]).toBe(other.address);
  });

  it("gives the same row two sequential upserts give (parity with the conflict clause)", async () => {
    // The SQLite store runs the identical ON CONFLICT clause row by row.
    const env = makeEnv();
    await env.explorer.contractCreations.upsertMany([first]);
    await env.explorer.contractCreations.upsertMany([again]);
    const sequential = await env.explorer.contractCreations.get(ADDR_C);
    const [folded] = mergeCreationsByAddress([first, again]);
    expect(folded).toEqual(sequential);
  });

  it("keeps a row with no duplicate exactly as it was", () => {
    expect(mergeCreationsByAddress([first, other])).toEqual([first, other]);
  });

  it("three rows fold like three sequential upserts: keep-previous and overwrite branches both exercised", async () => {
    // A(null,0,null) → B("h",1,null) → C(null,0,"im"): bytecode_hash must KEEP "h"
    // (C is null), is_proxy must take C's 0, implementation must take C's "im".
    const a = { ...first };
    const b = { ...first, creator: "0xb000000000000000000000000000000000000000", txHash: "0xtxb", blockNumber: first.blockNumber + 1, bytecodeHash: "0xh", isProxy: 1, implementation: null };
    const c = { ...first, creator: "0xc000000000000000000000000000000000000000", txHash: "0xtxc", blockNumber: first.blockNumber + 2, bytecodeHash: null, isProxy: 0, implementation: "0xim" };
    const env = makeEnv();
    for (const row of [a, b, c]) await env.explorer.contractCreations.upsertMany([row]);
    const sequential = await env.explorer.contractCreations.get(ADDR_C);
    const [folded] = mergeCreationsByAddress([a, b, c]);
    expect(folded).toEqual(sequential);
    expect(folded).toMatchObject({ creator: first.creator, txHash: "0xtx1", bytecodeHash: "0xh", isProxy: 0, implementation: "0xim" });
  });
});

describe("PgExplorerGapRepository — blocked blocks", () => {
  const norm = (s: string) => s.replace(/\s+/g, " ");
  it("records a blocked block once and bumps attempts on repeats", async () => {
    const { statements, repos } = fakeRepos();
    await repos.gaps.recordBlocked(76_520_462, "block body not found", 1_000);
    expect(statements).toHaveLength(1);
    const sql = norm(statements[0].text);
    expect(sql).toContain("INSERT INTO explorer_blocked_blocks");
    expect(sql).toContain("ON CONFLICT (block_number) DO UPDATE");
    expect(sql).toContain("attempts = explorer_blocked_blocks.attempts + 1");
    // A block that fails again after a heal is owed again.
    expect(sql).toContain("healed_ts = NULL, healed_via = NULL");
    expect(statements[0].params).toEqual([76_520_462, "block body not found", 1_000]);
  });

  it("lists blocked blocks least recently tried first and reads node-pg strings back as numbers", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([
      { block_number: "76520462", reason: "block body not found", attempts: "2", first_failed_ts: "1000", last_failed_ts: "2000" },
    ]);
    expect(await repos.gaps.listBlocked(8)).toEqual([
      { blockNumber: 76_520_462, reason: "block body not found", attempts: 2, firstFailedTs: 1_000, lastFailedTs: 2_000 },
    ]);
    expect(norm(statements[0].text)).toContain("WHERE healed_ts IS NULL ORDER BY last_failed_ts ASC, block_number ASC LIMIT $1");

    expect(statements[0].params).toEqual([8]);
  });

  it("summarises unhealed rows and fallback use, with null bounds when empty", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ blocks: "0", oldest: null, newest: null, fallback_healed: "0", last_fallback_ts: null }]);
    expect(await repos.gaps.blockedSummary()).toEqual({
      blocks: 0,
      oldest: null,
      newest: null,
      fallbackHealed: 0,
      lastFallbackHealTs: null,
    });
    results.push([
      { blocks: "0", oldest: null, newest: null, fallback_healed: "7", last_fallback_ts: "1791300000000" },
    ]);
    expect(await repos.gaps.blockedSummary()).toEqual({
      blocks: 0,
      oldest: null,
      newest: null,
      fallbackHealed: 7,
      lastFallbackHealTs: 1_791_300_000_000,
    });
    const sql = norm(statements[0].text);
    expect(sql).toContain("COUNT(*) FILTER (WHERE healed_ts IS NULL) AS blocks");
    expect(sql).toContain("COUNT(*) FILTER (WHERE healed_via = 'fallback') AS fallback_healed");
  });

  it("marks a block healed, keeping its row, and inserts one the fallback healed before it was set aside", async () => {
    const { statements, repos } = fakeRepos();
    await repos.gaps.markHealed(76_520_462, "fallback", "block body not found", 2_000);
    const sql = norm(statements[0].text);
    expect(sql).toContain("INSERT INTO explorer_blocked_blocks");
    expect(sql).toContain("ON CONFLICT (block_number) DO UPDATE SET healed_ts = EXCLUDED.healed_ts, healed_via = EXCLUDED.healed_via");
    expect(sql).not.toContain("DELETE");
    expect(statements[0].params).toEqual([76_520_462, "block body not found", 2_000, "fallback"]);
  });
});

// ---------------------------------------------------------------------------
// Explorer Plan A PR-1: writes, counts and the pruner work on both table
// shapes. A fake catalog stands in for pg_class / pg_inherits so one test can
// see public.transactions plain, then partitioned, then plain again; the
// real-Postgres proof of the same statements on both shapes is the PGlite
// rehearsal recorded in the PR.
// ---------------------------------------------------------------------------

const RELKIND_SQL = "SELECT relkind::text AS kind FROM pg_class WHERE oid = to_regclass($1)";
const flatSql = (s: string) => s.replace(/\s+/g, " ").trim();

interface CatalogFixture {
  /** relkind per schema-qualified name; absent means the relation does not exist. */
  kinds: Record<string, string>;
  /** Attached, not detach-pending children per parent, as LIVE_CHILDREN_SQL returns them. */
  children: Record<string, Array<{ relation: string; relkind?: string; tuples?: number; bound: string }>>;
}

const PLAIN: CatalogFixture = { kinds: { "public.transactions": "r" }, children: {} };
const PARTITIONED: CatalogFixture = {
  kinds: { "public.transactions": "p" },
  children: {
    "public.transactions": [
      { relation: "public.transactions_legacy", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
      { relation: "public.transactions_p0084", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
      { relation: "public.transactions_p0085", bound: "FOR VALUES FROM ('85000000') TO ('86000000')" },
    ],
  },
};

/**
 * Repositories over a fake executor that answers the catalog reads from
 * `catalog()` (re-read on every statement, so a test can swap it between
 * windows) and reports step 1's RETURNING rows through `returned`, which gets
 * the (hash, block) of every row the INSERT sent, in VALUES order.
 */
function catalogRepos(
  catalog: () => CatalogFixture,
  returned: (sent: Array<{ hash: string; block: number }>) => Array<{ hash: string; block_number: number }> = () => [],
) {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      const p = [...(params ?? [])];
      statements.push({ text, params: p });
      let rows: unknown[] = [];
      const fixture = catalog();
      if (text === RELKIND_SQL) {
        const kind = fixture.kinds[String(p[0])];
        rows = kind ? [{ kind }] : [];
      } else if (text === LIVE_CHILDREN_SQL) {
        rows = (fixture.children[String(p[0])] ?? []).map((c) => ({ relkind: "r", tuples: 0, ...c }));
      } else if (text.startsWith("INSERT INTO transactions")) {
        const sent: Array<{ hash: string; block: number }> = [];
        for (let i = 0; i < p.length; i += 26) sent.push({ hash: String(p[i]), block: Number(p[i + 1]) });
        rows = returned(sent);
      }
      return { rows: rows as T[], rowCount: rows.length };
    },
  };
  const pg = { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) };
  return { statements, repos: createPgExplorerRepositories(pg as never) };
}

/** Step 1 reporting every row as new: the hot live path. */
const allNew = (sent: Array<{ hash: string; block: number }>) =>
  sent.map((s) => ({ hash: s.hash, block_number: s.block }));

/** Step 2's statement for `rows` VALUES rows against `relation`, whitespace-normalized. */
function expectedTxUpdate(relation: string, rows: number): string {
  const casts = ["text", "bigint", "text", "bigint", "int", "text", "text", "int", "text", "text", "text", "bigint", "bigint", "text", "text", "text"];
  const tuples = Array.from({ length: rows }, (_, r) => `(${casts.map((c, i) => `$${r * 16 + i + 1}::${c}`).join(", ")})`);
  return flatSql(`UPDATE ${relation} AS t SET
    block_number = v.block_number, block_hash = v.block_hash, ts = v.ts, tx_index = v.tx_index,
    to_addr = v.to_addr, created_contract = v.created_contract,
    status = COALESCE(v.status, t.status), gas_used = COALESCE(v.gas_used, t.gas_used),
    effective_gas_price = COALESCE(v.egp, t.effective_gas_price), fee = COALESCE(v.fee, t.fee),
    log_count = v.log_count, token_transfer_count = v.ttc,
    category = v.category, error = v.error, method_name = v.method_name
  FROM (VALUES ${tuples.join(", ")})
    AS v(hash, block_number, block_hash, ts, tx_index, to_addr, created_contract, status, gas_used,
         egp, fee, log_count, ttc, category, error, method_name)
  WHERE t.hash = v.hash
    AND (t.block_number, t.block_hash, t.ts, t.tx_index, t.to_addr, t.created_contract, t.status,
         t.gas_used, t.effective_gas_price, t.fee, t.log_count, t.token_transfer_count,
         t.category, t.error, t.method_name)
        IS DISTINCT FROM
        (v.block_number, v.block_hash, v.ts, v.tx_index, v.to_addr, v.created_contract,
         COALESCE(v.status, t.status), COALESCE(v.gas_used, t.gas_used),
         COALESCE(v.egp, t.effective_gas_price), COALESCE(v.fee, t.fee),
         v.log_count, v.ttc, v.category, v.error, v.method_name)`);
}

const updates = (statements: Array<{ text: string; params: unknown[] }>) =>
  statements.filter((s) => s.text.startsWith("UPDATE "));
const updateTarget = (text: string) => /^UPDATE (\S+) AS t/.exec(text)?.[1];

describe("targetless DO NOTHING on the three insert-only tables (Plan A PR-1)", () => {
  const log: StoredLog = {
    txHash: "0xl", logIndex: 3, blockNumber: 7, ts: 70, address: ADDR, topic0: "0xt0", topic1: null,
    topic2: null, topic3: null, data: "0x", eventName: null, decoded: null, decoder: null,
  };
  const transfer: StoredTokenTransfer = {
    chainId: 0, txHash: "0xl", logIndex: 3, blockNumber: 7, ts: 70, token: "0xtok", from: ADDR, to: OTHER,
    amount: "1", decimals: null, symbol: null, name: null, isMint: 0, isBurn: 0,
  };
  const native: StoredNativeTransfer = { txHash: "0xl", blockNumber: 7, ts: 70, from: ADDR, to: OTHER, value: "1", isInternal: 0 };

  it("logs, token_transfers and native_transfers arbitrate on the key of the relation each row lands in", async () => {
    // A conflict target names a parent-level unique index; a partitioned
    // parent has none, so the targeted clause failed with 42P10 there. On the
    // plain tables each primary key is the only unique index, so the
    // targetless clause skips exactly what the targeted one skipped.
    const { statements, repos } = fakeRepos();
    await repos.logs.insertMany([log]);
    await repos.tokenTransfers.insertMany([transfer]);
    await repos.nativeTransfers.insertMany([native]);

    expect(statements.map((s) => flatSql(s.text))).toEqual([
      "INSERT INTO logs (tx_hash, log_index, block_number, ts, address, topic0, topic1, topic2, topic3, data, event_name, decoded, decoder) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING",
      "INSERT INTO token_transfers (chain_id, tx_hash, log_index, block_number, ts, token, from_addr, to_addr, amount, decimals, symbol, name, is_mint, is_burn) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING",
      "INSERT INTO native_transfers (tx_hash, block_number, ts, from_addr, to_addr, value, is_internal) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
    ]);
    expect(statements[0].params).toEqual(["0xl", 3, 7, 70, ADDR, "0xt0", null, null, null, "0x", null, null, null]);
    expect(statements[2].params).toEqual(["0xl", 7, 70, ADDR, OTHER, "1", 0]);
  });

  it("an empty batch issues nothing", async () => {
    const { statements, repos } = fakeRepos();
    await repos.logs.insertMany([]);
    await repos.nativeTransfers.insertMany([]);
    expect(statements).toHaveLength(0);
  });
});

describe("PgTransactionRepository.upsertMany: the two-step on both table shapes (Plan A PR-1)", () => {
  it("an all-new window is one targetless insert returning (hash, block_number), and nothing else", async () => {
    // The hot live path: no catalog read, no update.
    const { statements, repos } = catalogRepos(() => PLAIN, allNew);
    await repos.transactions.upsertMany([
      storedTx({ hash: "0xa", blockNumber: 10 }),
      storedTx({ hash: "0xb", blockNumber: 11 }),
    ]);

    expect(statements).toHaveLength(1);
    const sql = flatSql(statements[0].text);
    expect(sql).toMatch(
      /^INSERT INTO transactions \(hash, block_number, block_hash, ts, tx_index, from_addr, .*, category, error\) VALUES \(\$1,.*,\$52\) ON CONFLICT DO NOTHING RETURNING hash, block_number$/,
    );
    expect(statements[0].params).toHaveLength(52);
    expect(statements[0].params.slice(0, 2)).toEqual(["0xa", 10]);
  });

  it("plain table: the conflicted rows are one UPDATE of public.transactions, the old SET list plus IS DISTINCT FROM, sorted by hash", async () => {
    const { statements, repos } = catalogRepos(
      () => PLAIN,
      (sent) => sent.filter((s) => s.hash === "0xnew").map((s) => ({ hash: s.hash, block_number: s.block })),
    );
    await repos.transactions.upsertMany([
      storedTx({
        hash: "0xc", blockNumber: 12, blockHash: "0xbh12", ts: 1012, txIndex: 4, status: 0, gasUsed: "21000",
        effectiveGasPrice: "10", fee: "210000", logCount: 2, tokenTransferCount: 1, category: "SWAP",
        error: "reverted", methodName: "swap",
      }),
      storedTx({ hash: "0xnew", blockNumber: 12 }),
      storedTx({ hash: "0xa", blockNumber: 11, status: null, createdContract: "0xcc" }),
    ]);

    expect(statements).toHaveLength(3);
    expect(statements[0].text.startsWith("INSERT INTO transactions (")).toBe(true);
    expect(statements[1]).toEqual({ text: RELKIND_SQL, params: ["public.transactions"] });
    expect(flatSql(statements[2].text)).toBe(expectedTxUpdate("public.transactions", 2));
    // 16 values per row: the hash, then the 15 columns the old DO UPDATE wrote.
    expect(statements[2].params).toEqual([
      "0xa", 11, null, 1000, 0, OTHER, "0xcc", null, null, null, null, 0, 0, null, null, null,
      "0xc", 12, "0xbh12", 1012, 4, OTHER, null, 0, "21000", "10", "210000", 2, 1, "SWAP", "reverted", "swap",
    ]);
  });

  it("partitioned parent: each conflicted row updates the partition its block routes to, never the parent", async () => {
    const { statements, repos } = catalogRepos(
      () => PARTITIONED,
      (sent) => sent.filter((s) => s.hash === "0xnew").map((s) => ({ hash: s.hash, block_number: s.block })),
    );
    await repos.transactions.upsertMany([
      storedTx({ hash: "0xd", blockNumber: 84_500_000 }),
      storedTx({ hash: "0xe", blockNumber: 85_999_999 }), // last block of p0085
      storedTx({ hash: "0xnew", blockNumber: 85_000_001 }),
      storedTx({ hash: "0xb", blockNumber: 84_000_000 }), // first block of p0084
      storedTx({ hash: "0xa", blockNumber: 83_999_999 }), // legacy [MINVALUE, 84M)
    ]);

    expect(statements[1]).toEqual({ text: RELKIND_SQL, params: ["public.transactions"] });
    // The routing listing: catalog rows only, bound deparsed with relid 0,
    // detach-pending children left out (amendment A2).
    expect(statements[2]).toEqual({ text: LIVE_CHILDREN_SQL, params: ["public.transactions"] });
    expect(statements[2].text).toContain("pg_get_expr(ch.relpartbound, 0)");
    expect(statements[2].text).toContain("NOT i.inhdetachpending");

    const ups = updates(statements);
    expect(ups.map((u) => updateTarget(u.text))).toEqual([
      "public.transactions_legacy",
      "public.transactions_p0084",
      "public.transactions_p0085",
    ]);
    expect(flatSql(ups[1].text)).toBe(expectedTxUpdate("public.transactions_p0084", 2));
    expect(ups.map((u) => u.params.filter((_, i) => i % 16 === 0))).toEqual([
      ["0xa"],
      ["0xb", "0xd"], // sorted by hash within the partition
      ["0xe"],
    ]);
  });

  it("three conflicted windows over plain -> partitioned -> plain each resolve their own targets in-transaction (A7)", async () => {
    // A routing map cached across windows would go stale when an operator
    // swaps (or un-swaps) the table under a live explorer, and every conflicted
    // window would then UPDATE a relation that is no longer there (42P01).
    let current = PLAIN;
    const { statements, repos } = catalogRepos(() => current);
    const windowTargets: Array<Array<string | undefined>> = [];
    for (const fixture of [PLAIN, PARTITIONED, PLAIN]) {
      current = fixture;
      const before = statements.length;
      await repos.transactions.upsertMany([storedTx({ hash: "0xr", blockNumber: 85_000_123 })]);
      const own = statements.slice(before);
      expect(own.filter((s) => s.text === RELKIND_SQL)).toHaveLength(1); // read again, every window
      const targets = updates(own).map((u) => updateTarget(u.text));
      // Never a relkind 'p' relation: the parent itself is not an update target.
      for (const t of targets) expect(fixture.kinds[t ?? ""]).not.toBe("p");
      windowTargets.push(targets);
    }
    expect(windowTargets).toEqual([
      ["public.transactions"],
      ["public.transactions_p0085"],
      ["public.transactions"],
    ]);
  });

  it("refuses to guess: a block no attached partition holds, a child that is not a plain table, a missing parent", async () => {
    const cases: Array<[CatalogFixture, number, RegExp]> = [
      // p0084 detach-pending: the listing leaves it out, so nothing covers 84.5M.
      [
        { kinds: PARTITIONED.kinds, children: { "public.transactions": [PARTITIONED.children["public.transactions"][2]] } },
        84_500_000,
        /no attached partition of public\.transactions holds block 84500000/,
      ],
      [
        {
          kinds: PARTITIONED.kinds,
          children: {
            "public.transactions": [
              { relation: "public.transactions_p0084", relkind: "p", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
            ],
          },
        },
        84_500_000,
        /refusing to update public\.transactions_p0084 \(relkind 'p'\)/,
      ],
      [{ kinds: {}, children: {} }, 1, /public\.transactions is missing/],
      [{ kinds: { "public.transactions": "v" }, children: {} }, 1, /relkind 'v'/],
    ];
    for (const [fixture, block, error] of cases) {
      const { statements, repos } = catalogRepos(() => fixture);
      await expect(repos.transactions.upsertMany([storedTx({ hash: "0xq", blockNumber: block })])).rejects.toThrow(error);
      expect(updates(statements)).toHaveLength(0);
    }
  });

  it("copies of one hash in a window fold into one UPDATE row, exactly like successive upserts", async () => {
    // c1 conflicts with a stored row, c2 conflicts too: the old clause applied
    // them in turn (receipt fields COALESCEd onto the previous value).
    const e = storedTx({
      hash: "0xd", blockNumber: 19, txIndex: 0, status: 1, gasUsed: "100", effectiveGasPrice: "3", fee: "300",
      category: "OLD", methodName: "old",
    });
    const c1 = storedTx({
      hash: "0xd", blockNumber: 20, txIndex: 1, status: 0, gasUsed: "21000", effectiveGasPrice: null, fee: "5",
      category: "A", methodName: "a",
    });
    const c2 = storedTx({
      hash: "0xd", blockNumber: 21, txIndex: 2, status: null, gasUsed: null, effectiveGasPrice: null, fee: "7",
      category: null, methodName: null,
    });
    const { statements, repos } = catalogRepos(() => PLAIN);
    await repos.transactions.upsertMany([c1, c2]);

    const ups = updates(statements);
    expect(ups).toHaveLength(1);
    const v = ups[0].params;
    expect(v).toEqual(["0xd", 21, null, 1000, 2, OTHER, null, 0, "21000", null, "7", 0, 0, null, null, null]);

    // Parity with the conflict clause, row by row: the SQLite store runs the
    // same ON CONFLICT(hash) DO UPDATE the Postgres path used to.
    const env = makeEnv();
    for (const row of [e, c1, c2]) await env.explorer.transactions.upsertMany([row]);
    const sequential = (await env.explorer.transactions.get("0xd"))!;
    const coalesce = (x: unknown, prev: unknown) => x ?? prev;
    expect({
      blockNumber: v[1], blockHash: v[2], ts: v[3], txIndex: v[4], to: v[5], createdContract: v[6],
      status: coalesce(v[7], e.status), gasUsed: coalesce(v[8], e.gasUsed),
      effectiveGasPrice: coalesce(v[9], e.effectiveGasPrice), fee: coalesce(v[10], e.fee),
      logCount: v[11], tokenTransferCount: v[12], category: v[13], error: v[14], methodName: v[15],
    }).toEqual({
      blockNumber: sequential.blockNumber, blockHash: sequential.blockHash, ts: sequential.ts,
      txIndex: sequential.txIndex, to: sequential.to, createdContract: sequential.createdContract,
      status: sequential.status, gasUsed: sequential.gasUsed, effectiveGasPrice: sequential.effectiveGasPrice,
      fee: sequential.fee, logCount: sequential.logCount, tokenTransferCount: sequential.tokenTransferCount,
      category: sequential.category, error: sequential.error, methodName: sequential.methodName,
    });
  });

  it("tells copies apart by (hash, block): the inserted copy is never re-applied, a copy in another partition is", async () => {
    // Plain: c1 inserted by step 1, c2 (same hash, a later block) conflicted with it.
    const c1 = storedTx({ hash: "0xd", blockNumber: 84_000_000, txIndex: 1 });
    const c2 = storedTx({ hash: "0xd", blockNumber: 85_000_000, txIndex: 2 });
    const plain = catalogRepos(
      () => PLAIN,
      () => [{ hash: "0xd", block_number: 84_000_000 }],
    );
    await plain.repos.transactions.upsertMany([c1, c2]);
    expect(updates(plain.statements).map((u) => u.params.slice(0, 2))).toEqual([["0xd", 85_000_000]]);

    // Partitioned: c1 conflicted in p0084 while c2 was inserted into p0085
    // (the hash key is per partition), so only c1 is applied, to p0084.
    const part = catalogRepos(
      () => PARTITIONED,
      () => [{ hash: "0xd", block_number: 85_000_000 }],
    );
    await part.repos.transactions.upsertMany([c1, c2]);
    expect(updates(part.statements).map((u) => [updateTarget(u.text), ...u.params.slice(0, 2)])).toEqual([
      ["public.transactions_p0084", "0xd", 84_000_000],
    ]);
  });

  it("chunks step 2 at 3,750 rows (16 parameters each), keeping hash order across chunks", async () => {
    const txs = Array.from({ length: 3_751 }, (_, i) =>
      storedTx({ hash: `0x${String(3_751 - i).padStart(5, "0")}`, blockNumber: 50 }),
    );
    const { statements, repos } = catalogRepos(() => PLAIN);
    await repos.transactions.upsertMany(txs);
    const ups = updates(statements);
    expect(ups.map((u) => u.params.length)).toEqual([60_000, 16]);
    expect(ups.map((u) => updateTarget(u.text))).toEqual(["public.transactions", "public.transactions"]);
    expect(ups[0].params[0]).toBe("0x00001");
    expect(ups[1].params[0]).toBe("0x03751");
  });

  it("upsert(tx) runs the same two-step", async () => {
    const { statements, repos } = catalogRepos(() => PLAIN, allNew);
    await repos.transactions.upsert(storedTx({ hash: "0xone" }));
    expect(statements).toHaveLength(1);
    expect(flatSql(statements[0].text)).toMatch(/ ON CONFLICT DO NOTHING RETURNING hash, block_number$/);
  });
});

describe("PgTransactionRepository.setReceiptData: one UPDATE per block (Plan A PR-1)", () => {
  const receipt = (hash: string, blockNumber: number) => ({
    hash, blockNumber, status: 1, gasUsed: "21000", effectiveGasPrice: "10", fee: "210000",
  });

  const RECEIPT_LOCK_SQL =
    "SELECT 1 FROM transactions WHERE block_number = ANY($1::bigint[]) AND hash = ANY($2::text[]) " +
    'ORDER BY tableoid::regclass::text COLLATE "C", hash COLLATE "C" FOR NO KEY UPDATE';

  it("updates through the parent keyed on the block and the hash, so a partitioned table is pruned to one partition", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.setReceiptData([receipt("0xA1", 100), receipt("0xb1", 99), receipt("0xa2", 100)]);

    expect(statements).toHaveLength(3); // the row locks, then one UPDATE per block
    const ups = updates(statements);
    expect(flatSql(ups[0].text)).toBe(
      "UPDATE transactions AS t SET status = v.status, gas_used = v.gas_used, effective_gas_price = v.egp, fee = v.fee " +
        "FROM (VALUES ($2::text, $3::int, $4::text, $5::text, $6::text), ($7::text, $8::int, $9::text, $10::text, $11::text)) " +
        "AS v(hash, status, gas_used, egp, fee) WHERE t.block_number = $1 AND t.hash = v.hash",
    );
    expect(ups.map((s) => s.params)).toEqual([
      [100, "0xa1", 1, "21000", "10", "210000", "0xa2", 1, "21000", "10", "210000"],
      [99, "0xb1", 1, "21000", "10", "210000"],
    ]);
  });

  it("first locks every row of the call in step 2's order, partition by name then hash, on either table shape (deadlock guard)", async () => {
    // Left to its plan, a per-block UPDATE drives from the block index and
    // locks the block's rows in tx_index DESC order, while a re-ingest's step 2
    // locks them in hash order, so the two deadlocked (40P01) on one shared
    // block. One statement now takes the UPDATEs' row lock on every row they
    // touch (their blocks x their hashes), sorted before it locks; the
    // UPDATEs then wait on nothing. It reads no catalog, so it is the same on
    // the plain table and through a partitioned parent.
    for (const fixture of [PLAIN, PARTITIONED]) {
      const { statements, repos } = catalogRepos(() => fixture);
      await repos.transactions.setReceiptData([receipt("0xb1", 100), receipt("0xA1", 99), receipt("0xa2", 100)]);

      expect(statements).toHaveLength(3);
      expect(flatSql(statements[0].text)).toBe(RECEIPT_LOCK_SQL);
      expect(updates(statements).map((u) => updateTarget(u.text))).toEqual(["transactions", "transactions"]);
      expect(statements[0].params).toEqual([
        [100, 99],
        ["0xb1", "0xa1", "0xa2"],
      ]);
    }

    // That is step 2's order on both shapes: one UPDATE per relation in name
    // order, each in hash order, both by plain string compare, which on these
    // ASCII names and hashes is the byte order COLLATE "C" sorts in.
    const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    const reingested = [
      storedTx({ hash: "0xb1", blockNumber: 85_000_001 }),
      storedTx({ hash: "0xa2", blockNumber: 84_000_001 }),
      storedTx({ hash: "0x9f", blockNumber: 85_000_002 }),
      storedTx({ hash: "0xa1", blockNumber: 83_999_999 }),
    ];
    for (const fixture of [PLAIN, PARTITIONED]) {
      const { statements, repos } = catalogRepos(() => fixture);
      await repos.transactions.upsertMany(reingested);
      const lockOrder = updates(statements).flatMap((u) =>
        u.params.filter((_, i) => i % 16 === 0).map((hash) => [updateTarget(u.text) ?? "", String(hash)]),
      );
      expect(lockOrder).toHaveLength(4);
      expect(lockOrder).toEqual([...lockOrder].sort(([ra, ha], [rb, hb]) => bytes(ra, rb) || bytes(ha, hb)));
    }
  });

  it("chunks a large block under the parameter limit, every chunk keyed on the same block", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.setReceiptData(Array.from({ length: 12_000 }, (_, i) => receipt(`0x${i}`, 7)));
    // The lock statement passes two arrays, so it is never chunked.
    expect(statements.map((s) => s.params.length)).toEqual([2, 1 + 11_999 * 5, 1 + 1 * 5]);
    expect(updates(statements).map((s) => s.params[0])).toEqual([7, 7]);
  });

  it("refuses a receipt row without a block number rather than updating nothing", async () => {
    const { statements, repos } = fakeRepos();
    await expect(
      repos.transactions.setReceiptData([{ ...receipt("0xa", 1), blockNumber: undefined as unknown as number }]),
    ).rejects.toThrow(/no block number/);
    expect(statements).toHaveLength(0);
  });
});

describe("pending-receipt and row counts on both table shapes (Plan A PR-1)", () => {
  const MISSING_SQL =
    "SELECT (SELECT relkind::text FROM pg_class WHERE oid = to_regclass('public.transactions')) AS kind, " +
    "(SELECT reltuples::bigint FROM pg_class WHERE oid = to_regclass('public.idx_tx_unenriched')) AS c";

  it("countMissingReceipts on the plain table: one catalog statement, the partial index's reltuples", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ kind: "r", c: "392000" }]);
    expect(await repos.transactions.countMissingReceipts()).toBe(392_000);
    expect(statements.map((s) => flatSql(s.text))).toEqual([MISSING_SQL]);
  });

  it("countMissingReceipts on a never-analyzed plain table keeps the exact fallback", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ kind: "r", c: -1 }]);
    results.push([{ c: 12 }]);
    expect(await repos.transactions.countMissingReceipts()).toBe(12);
    expect(statements[1].text).toBe("SELECT COUNT(*) AS c FROM transactions WHERE gas_used IS NULL");
  });

  it("countMissingReceipts on a partitioned table sums the partitions' partial indexes from the catalog, never COUNT(*)", async () => {
    // The parent has no reltuples, and idx_tx_unenriched covers only legacy.
    const { statements, results, repos } = fakeRepos();
    results.push([{ kind: "p", c: "390000" }]);
    results.push([{ c: "391234" }]);
    expect(await repos.transactions.countMissingReceipts()).toBe(391_234);
    expect(statements).toHaveLength(2);
    expect(flatSql(statements[1].text)).toBe(
      "SELECT COALESCE(SUM(GREATEST(ic.reltuples, 0)::bigint), 0)::bigint AS c FROM pg_inherits i " +
        "JOIN pg_index x ON x.indrelid = i.inhrelid JOIN pg_class ic ON ic.oid = x.indexrelid " +
        "WHERE i.inhparent = to_regclass('public.transactions') AND NOT i.inhdetachpending AND x.indpred IS NOT NULL",
    );
    expect(statements.some((s) => s.text.includes("COUNT(*)"))).toBe(false);
  });

  it("table counts on a partitioned parent are the partitions' estimates summed, never an exact COUNT(*)", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ kind: "p", c: -1 }]);
    results.push([
      { relation: "public.token_transfers_legacy", relkind: "r", tuples: "52704604", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
      { relation: "public.token_transfers_p0084", relkind: "r", tuples: "7400000", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
    ]);
    expect(await repos.tokenTransfers.count()).toBe(52_704_604 + 7_400_000);
    expect(statements[0].params).toEqual(["public.token_transfers"]);
    expect(statements[1].text).toBe(LIVE_CHILDREN_SQL);
    expect(statements.some((s) => s.text.includes("COUNT(*)"))).toBe(false);
  });
});

describe("retention floors on the Postgres readers and writers (Plan A PR-2)", () => {
  const FLOORS = {
    [META_EXPLORER_RETENTION_FLOORS]: JSON.stringify({
      policy: { days: 7, txMult: 2 },
      cutoffs: { logs: 1_000, token_transfers: 1_000, native_transfers: 1_000, transactions: 500 },
      floors: { logs: 100, token_transfers: 200, native_transfers: 300, transactions: 50 },
      at: 1,
    }),
  };
  const READER_KEYS = [
    META_EXPLORER_RETENTION_FLOORS,
    "explorer:partitioning:legacy:logs",
    "explorer:partitioning:legacy:token_transfers",
    "explorer:partitioning:legacy:native_transfers",
    "explorer:partitioning:legacy:transactions",
  ];

  it("every user-facing transactions read stops at the transactions floor", async () => {
    const { statements, results, repos, metaReads } = fakeRepos(FLOORS);
    // get, latest, latest, byBlock(50), countForAddress, in statement order.
    results.push([storedTxRow(80, "0xa"), storedTxRow(120, "0xa")], [], [], [], [{ c: 0 }]);
    expect((await repos.transactions.get("0xA"))?.blockNumber).toBe(120); // the newer copy (A10)
    await repos.transactions.latest(10);
    await repos.transactions.latest(10, 900);
    expect(await repos.transactions.byBlock(49)).toEqual([]); // below the floor: no statement
    await repos.transactions.byBlock(50);
    await repos.transactions.countForAddress(ADDR);

    expect(statements.map((s) => [flatSql(s.text), s.params])).toEqual([
      ["SELECT * FROM transactions WHERE hash=$1 AND block_number >= $2", ["0xa", 50]],
      ["SELECT * FROM transactions WHERE block_number >= $2 ORDER BY block_number DESC, tx_index DESC LIMIT $1", [10, 50]],
      [
        "SELECT * FROM transactions WHERE (block_number, tx_index) < ($1, $2) AND block_number >= $4 AND block_number <= $1 ORDER BY block_number DESC, tx_index DESC LIMIT $3",
        [900, 0, 10, 50],
      ],
      ["SELECT * FROM transactions WHERE block_number=$1 ORDER BY tx_index ASC LIMIT $2", [50, 1000]],
      ["SELECT COUNT(*) AS c FROM transactions WHERE (from_addr=$1 OR to_addr=$1) AND block_number >= $2", [ADDR, 50]],
    ]);
    // One floor read served them all (the per-process cache), keys in one statement.
    expect(metaReads).toHaveLength(1);
    expect(metaReads[0].params).toEqual([READER_KEYS]);
  });

  it("byTx reads one block of the transaction (required hint), [] below the table's own floor", async () => {
    const { statements, repos } = fakeRepos(FLOORS);
    expect(await repos.logs.byTx("0xH", 99)).toEqual([]);
    expect(await repos.tokenTransfers.byTx("0xH", 199)).toEqual([]);
    expect(await repos.nativeTransfers.byTx("0xH", 299)).toBeUndefined();
    expect(statements).toHaveLength(0);

    await repos.logs.byTx("0xH", 400);
    await repos.tokenTransfers.byTx("0xH", 400);
    await repos.nativeTransfers.byTx("0xH", 400);
    expect(statements.map((s) => [s.text, s.params])).toEqual([
      ["SELECT * FROM logs WHERE block_number=$2 AND tx_hash=$1 ORDER BY log_index ASC", ["0xh", 400]],
      ["SELECT * FROM token_transfers WHERE block_number=$2 AND tx_hash=$1 ORDER BY log_index ASC", ["0xh", 400]],
      ["SELECT * FROM native_transfers WHERE block_number=$2 AND tx_hash=$1", ["0xh", 400]],
    ]);
  });

  it("token-transfer reads stop at the token_transfers floor; byToken also bounds the block by its cursor", async () => {
    const { statements, results, repos } = fakeRepos(FLOORS);
    results.push([], [], [{ c: 0 }], []);
    await repos.tokenTransfers.byToken(OTHER, 25, 900, 4);
    await repos.tokenTransfers.byAddress(ADDR, 25, 900);
    await repos.tokenTransfers.countByToken(OTHER.toUpperCase());
    await repos.tokenTransfers.firstInboundByToken(OTHER, 7);
    expect(statements[0].text).toBe(
      "SELECT * FROM token_transfers WHERE token=$1 AND (block_number, log_index) < ($2, $3) AND block_number >= $5 AND block_number <= $2 ORDER BY block_number DESC, log_index DESC LIMIT $4",
    );
    expect(statements[0].params).toEqual([OTHER, 900, 4, 25, 200]);
    expect(statements[1].params).toEqual([ADDR, 900, 0, 25, 200]);
    expect(statements[2]).toEqual({
      text: "SELECT COUNT(*) AS c FROM token_transfers WHERE token=$1 AND block_number >= $2",
      params: [OTHER, 200],
    });
    expect(flatSql(statements[3].text)).toContain(
      "WHERE token=$1 AND to_addr != from_addr AND block_number >= $3 GROUP BY to_addr",
    );
    expect(statements[3].params).toEqual([OTHER, 7, 200]);
  });

  it("every composite-cursor listing probe also bounds the block by its cursor, beside its table's floor", async () => {
    // A row comparison prunes no partition (PostgreSQL 16), so a probe that
    // pages on (block_number, index) without block_number <= <cursor block>
    // would plan and open every retained leaf once the table is partitioned,
    // while still returning the right rows to every test that only reads them.
    const { statements, repos } = fakeRepos(FLOORS);
    await repos.transactions.latest(10, 900, 4);
    for (const dir of ["from", "to", "all"] as const) await repos.transactions.byAddress(ADDR, dir, 10, 900, 4);
    await repos.tokenTransfers.byAddress(ADDR, 10, 900, 7);
    await repos.tokenTransfers.byToken(OTHER, 10, 900, 7);
    const expected = [
      { probes: 1, floor: 50 }, // transactions.latest
      { probes: 1, floor: 50 }, // byAddress from
      { probes: 1, floor: 50 }, // byAddress to
      { probes: 2, floor: 50 }, // byAddress all
      { probes: 2, floor: 200 }, // tokenTransfers.byAddress
      { probes: 1, floor: 200 }, // tokenTransfers.byToken
    ];
    const param = (probe: string, re: RegExp): number => {
      const m = re.exec(probe);
      if (!m) throw new Error(`no ${re.source} in: ${probe}`);
      return Number(m[1] ?? m[2]);
    };
    // The cursor's block parameter, as a row comparison or as the address
    // transfer list spells it (NOT the boundary block's later rows).
    const CURSOR =
      /\(block_number, (?:tx|log)_index\) < \(\$(\d+), \$\d+\)|NOT \(block_number = \$(\d+) AND (?:tx|log)_index >= \$\d+\)/;
    expect(statements).toHaveLength(expected.length);
    statements.forEach((s, i) => {
      const probes = s.text.split("UNION");
      expect(probes).toHaveLength(expected[i].probes);
      for (const probe of probes) {
        const cursorBlock = param(probe, CURSOR);
        expect(param(probe, /block_number <= \$(\d+)/)).toBe(cursorBlock);
        expect(s.params[cursorBlock - 1]).toBe(900);
        expect(s.params[param(probe, /block_number >= \$(\d+)/) - 1]).toBe(expected[i].floor);
      }
    });
  });

  it("the internal readers stay unfloored; the NFT normalizer's hash sets are bounded by its chunk", async () => {
    const { statements, repos } = fakeRepos(FLOORS);
    await repos.nftMarket.transactionsByHashes(["0xa", "0xb"], 10, 20);
    await repos.nftMarket.tokenTransfersByTxHashes(["0xa"], OTHER.toUpperCase(), 10, 20);
    await repos.tokenTransfers.byBlockRange(1, 2);
    await repos.nativeTransfers.byBlockRange(1, 2);
    await repos.relationships.aggregateTxRange(1, 2);
    expect(statements[0]).toEqual({
      text: "SELECT * FROM transactions WHERE block_number BETWEEN $2 AND $3 AND hash = ANY($1)",
      params: [["0xa", "0xb"], 10, 20],
    });
    expect(statements[1]).toEqual({
      text: "SELECT * FROM token_transfers WHERE block_number BETWEEN $3 AND $4 AND token = $1 AND tx_hash = ANY($2)",
      params: [OTHER, ["0xa"], 10, 20],
    });
    expect(statements.slice(2).every((s) => !s.text.includes(">= $"))).toBe(true);
    expect(await repos.nftMarket.transactionsByHashes([], 10, 20)).toEqual([]);
    expect(statements).toHaveLength(5);
  });

  it("with no floors record every floor is 0: today's reads, plus an always-true predicate", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.latest(5);
    await repos.logs.byTx("0xh", 0);
    expect(statements.map((s) => s.params)).toEqual([[5, 0], ["0xh", 0]]);
  });

  it("a damaged floors record reads as 0 everywhere (fail open)", async () => {
    const { statements, repos } = fakeRepos({ [META_EXPLORER_RETENTION_FLOORS]: "{not json" });
    await repos.transactions.byAddress(ADDR, "from", 3);
    expect(statements[0].params).toEqual([ADDR, Number.MAX_SAFE_INTEGER, 0, 3, 0]);
    expect(await repos.retention.readForWrite()).toEqual({ floors: ZERO_TABLE_NUMBERS, cutoffs: ZERO_TABLE_NUMBERS });
  });

  it("the reader floor cache: one read per TTL, re-read at TTL 0, shared by concurrent misses, invalidated by a write", async () => {
    const cached = fakeRepos(FLOORS);
    cached.results.push([], [], [{ c: 0 }]);
    await Promise.all([
      cached.repos.transactions.latest(1),
      cached.repos.logs.byTx("0xh", 150),
      cached.repos.tokenTransfers.countByToken(OTHER),
    ]);
    await cached.repos.transactions.latest(1);
    expect(cached.metaReads).toHaveLength(1);

    const fresh = fakeRepos(FLOORS, { retentionFloorTtlMs: 0 });
    await fresh.repos.transactions.latest(1);
    await fresh.repos.transactions.latest(1);
    expect(fresh.metaReads).toHaveLength(2);

    // This process's own publish is seen at once by its own readers.
    const writer = fakeRepos(FLOORS);
    await writer.repos.transactions.latest(1);
    writer.meta[META_EXPLORER_RETENTION_FLOORS] = JSON.stringify({
      ...(JSON.parse(FLOORS[META_EXPLORER_RETENTION_FLOORS]) as object),
      floors: { logs: 100, token_transfers: 200, native_transfers: 300, transactions: 77 },
    });
    await writer.repos.retention.writeRecord(parseRetentionFloors(writer.meta[META_EXPLORER_RETENTION_FLOORS])!);
    await writer.repos.transactions.latest(1);
    expect(writer.statements.at(-1)?.params).toEqual([1, 77]);
    expect(writer.metaReads).toHaveLength(2);
  });

  it("a floor read in flight when this process publishes never repopulates the cache with the old floors", async () => {
    let release: (() => void) | undefined;
    let current = FLOORS[META_EXPLORER_RETENTION_FLOORS];
    let reads = 0;
    const params: unknown[][] = [];
    const exec: PgExecutor = {
      query: async <T>(text: string, p?: readonly unknown[]) => {
        if (text === META_KEYS_SQL) {
          reads++;
          const value = current; // the snapshot this read sees
          if (reads === 1) await new Promise<void>((r) => (release = r));
          return { rows: [{ key: META_EXPLORER_RETENTION_FLOORS, value }] as T[], rowCount: 1 };
        }
        if (text.startsWith("SELECT * FROM transactions")) params.push([...(p ?? [])]);
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const repos = createPgExplorerRepositories({ exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never);
    const first = repos.transactions.latest(1); // its floor read parks, seeing the old record
    await Promise.resolve();
    const raised = { ...(JSON.parse(current) as Record<string, unknown>), floors: { logs: 1, token_transfers: 1, native_transfers: 1, transactions: 99 } };
    current = JSON.stringify(raised);
    await repos.retention.writeRecord(parseRetentionFloors(current)!);
    release!();
    await first;
    await repos.transactions.latest(1);
    // The parked read answered its own caller with what it saw; the next reader re-read.
    expect(params.map((p) => p.at(-1))).toEqual([50, 99]);
    expect(reads).toBe(2);
  });

  it("a failed floor read keeps the last floors read, and 0 before the first", async () => {
    let failing = true;
    const params: unknown[][] = [];
    const exec: PgExecutor = {
      query: async <T>(text: string, p?: readonly unknown[]) => {
        if (text === META_KEYS_SQL) {
          if (failing) throw new Error("connection reset");
          const rows = [{ key: META_EXPLORER_RETENTION_FLOORS, value: FLOORS[META_EXPLORER_RETENTION_FLOORS] }] as T[];
          return { rows, rowCount: 1 };
        }
        params.push([...(p ?? [])]);
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const repos = createPgExplorerRepositories(
      { exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never,
      { retentionFloorTtlMs: 0 },
    );
    await repos.transactions.latest(1);
    failing = false;
    await repos.transactions.latest(1);
    failing = true;
    await repos.transactions.latest(1);
    expect(params).toEqual([[1, 0], [1, 50], [1, 50]]);
  });

  it("readForWrite: one statement, max(retention, storage floor) per table and the published cutoffs (A9)", async () => {
    const { repos, metaReads, statements } = fakeRepos({
      ...FLOORS,
      [META_EXPLORER_STORAGE_FLOORS]: JSON.stringify({ logs: 150, transactions: 10 }),
    });
    expect(await repos.retention.readForWrite()).toEqual({
      floors: { logs: 150, token_transfers: 200, native_transfers: 300, transactions: 50 },
      cutoffs: { logs: 1_000, token_transfers: 1_000, native_transfers: 1_000, transactions: 500 },
    });
    expect(metaReads).toHaveLength(1);
    expect(metaReads[0].params).toEqual([
      [META_EXPLORER_RETENTION_FLOORS, META_EXPLORER_STORAGE_FLOORS, META_EXPLORER_PRUNE_ENABLED],
    ]);
    expect(statements).toHaveLength(0);
    // Absent keys: store everything.
    expect(await fakeRepos().repos.retention.readForWrite()).toEqual({
      floors: ZERO_TABLE_NUMBERS,
      cutoffs: ZERO_TABLE_NUMBERS,
    });
  });

  it("readForWrite while the operator has paused pruning: the storage floors alone, no cutoff, in the same statement", async () => {
    // A paused pruner deletes nothing, so a writer skips nothing a leaf can
    // still hold: a longer window applied before pruning resumes must find
    // the rows written during the pause (review finding write-2).
    for (const off of ["0", "off", "false", "no", " OFF "]) {
      const { repos, metaReads, statements } = fakeRepos({
        ...FLOORS,
        [META_EXPLORER_STORAGE_FLOORS]: JSON.stringify({ logs: 150, transactions: 10 }),
        [META_EXPLORER_PRUNE_ENABLED]: off,
      });
      expect(await repos.retention.readForWrite()).toEqual({
        floors: { logs: 150, token_transfers: 0, native_transfers: 0, transactions: 10 },
        cutoffs: ZERO_TABLE_NUMBERS,
      });
      expect(metaReads).toHaveLength(1);
      expect(statements).toHaveLength(0);
    }
    // Switched back on (or never written): the floors apply again.
    for (const on of ["1", "on", ""]) {
      const { repos } = fakeRepos({ ...FLOORS, [META_EXPLORER_PRUNE_ENABLED]: on });
      expect((await repos.retention.readForWrite()).floors).toEqual({
        logs: 100,
        token_transfers: 200,
        native_transfers: 300,
        transactions: 50,
      });
    }
    // Readers keep the floors through a pause: nothing below them shows.
    const paused = fakeRepos({ ...FLOORS, [META_EXPLORER_PRUNE_ENABLED]: "0" });
    await paused.repos.transactions.latest(5);
    expect(paused.statements[0].params).toEqual([5, 50]);
  });

  it("writeRecord is one upsert of the floors key; readState parses both keys", async () => {
    const { repos, statements } = fakeRepos(FLOORS);
    const state = await repos.retention.readState();
    expect(state?.record?.floors.transactions).toBe(50);
    expect(state?.storage).toEqual(ZERO_TABLE_NUMBERS);
    await repos.retention.writeRecord(state!.record!);
    expect(statements).toEqual([
      {
        text: "INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params: [META_EXPLORER_RETENTION_FLOORS, FLOORS[META_EXPLORER_RETENTION_FLOORS]],
      },
    ]);
  });

  it("blocks.maxNumberBefore and tsAtOrBelow are single ordered seeks", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ n: "84000123" }], [{ ts: "1790000000" }], []);
    expect(await repos.blocks.maxNumberBefore(1_790_000_001)).toBe(84_000_123);
    expect(await repos.blocks.tsAtOrBelow(84_000_200)).toBe(1_790_000_000);
    expect(await repos.blocks.maxNumberBefore(1)).toBeNull();
    expect(statements.map((s) => [s.text, s.params])).toEqual([
      ["SELECT number AS n FROM blocks WHERE ts < $1 ORDER BY ts DESC, number DESC LIMIT 1", [1_790_000_001]],
      ["SELECT ts FROM blocks WHERE number <= $1 ORDER BY number DESC LIMIT 1", [84_000_200]],
      ["SELECT number AS n FROM blocks WHERE ts < $1 ORDER BY ts DESC, number DESC LIMIT 1", [1]],
    ]);
  });

  it("counts of a partitioned table scale each partition to its part above the floor (design 4.4)", async () => {
    const { statements, results, repos } = fakeRepos({
      [META_EXPLORER_RETENTION_FLOORS]: JSON.stringify({
        policy: { days: 7, txMult: 2 },
        cutoffs: { logs: 1, token_transfers: 1, native_transfers: 1, transactions: 1 },
        floors: { logs: 0, token_transfers: 84_500_000, native_transfers: 80_000_000, transactions: 0 },
        at: 1,
      }),
      "explorer:partitioning:legacy:native_transfers": JSON.stringify({ c: 84_000_000, lo: 77_000_000, swappedAt: 1 }),
    });
    // token_transfers: legacy wholly below the floor (0), p0084 cut in half, p0085 in full.
    results.push([{ kind: "p", c: -1 }]);
    results.push([
      { relation: "public.token_transfers_legacy", relkind: "r", tuples: "7000000", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
      { relation: "public.token_transfers_p0084", relkind: "r", tuples: "1000000", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
      { relation: "public.token_transfers_p0085", relkind: "r", tuples: "300000", bound: "FOR VALUES FROM ('85000000') TO ('86000000')" },
    ]);
    expect(await repos.tokenTransfers.count()).toBe(500_000 + 300_000);
    // native_transfers: the legacy leaf [77M from its record, 84M) cut at 80M keeps 4/7.
    results.push([{ kind: "p", c: -1 }]);
    results.push([
      { relation: "public.native_transfers_legacy", relkind: "r", tuples: "7000000", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
      { relation: "public.native_transfers_p0084", relkind: "r", tuples: "10", bound: "FOR VALUES FROM ('84000000') TO ('85000000')" },
    ]);
    expect(await repos.nativeTransfers.count()).toBe(4_000_000 + 10);
    // transactions: floor 0, and a base leaf with no legacy record counts in full.
    results.push([{ kind: "p", c: -1 }]);
    results.push([
      { relation: "public.transactions_base", relkind: "r", tuples: "123", bound: "FOR VALUES FROM (MINVALUE) TO ('84000000')" },
    ]);
    expect(await repos.transactions.count()).toBe(123);
    expect(statements.some((s) => s.text.includes("COUNT(*)"))).toBe(false);
    expect(statements.filter((s) => s.text === LIVE_CHILDREN_SQL)).toHaveLength(3);
  });

  it("counts of a plain table ignore the floors: today's estimate (the pruner's deletes already apply them)", async () => {
    const { statements, results, repos } = fakeRepos(FLOORS);
    results.push([{ kind: "r", c: "96142400" }]);
    expect(await repos.transactions.count()).toBe(96_142_400);
    expect(statements).toHaveLength(1);
  });
});

/** A transactions row as Postgres returns it. */
function storedTxRow(block: number, hash: string) {
  return {
    hash, block_number: block, block_hash: null, ts: block, tx_index: 0, from_addr: ADDR, to_addr: OTHER,
    created_contract: null, nonce: null, value: "0", gas: null, gas_price: null, max_fee: null,
    max_priority_fee: null, tx_type: null, input: "0x", method_selector: null, method_name: null, status: 1,
    gas_used: null, effective_gas_price: null, fee: null, log_count: 0, token_transfer_count: 0, category: null,
    error: null,
  };
}

describe("partition gate errors and the partition seam (Explorer Plan A PR-3)", () => {
  const log: StoredLog = {
    txHash: "0xa", logIndex: 0, blockNumber: 96_000_005, ts: 1, address: ADDR, topic0: null, topic1: null,
    topic2: null, topic3: null, data: "0x", eventName: null, decoded: null, decoder: null,
  };
  const failingWith = (err: unknown) => {
    const exec: PgExecutor = {
      query: async () => {
        throw err as Error;
      },
    };
    return createPgExplorerRepositories({ exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never);
  };

  it("a missing partition and a legacy-range violation surface typed, inside a transaction and outside (A8)", async () => {
    const noPartition = Object.assign(new Error('no partition of relation "logs" found for row'), {
      code: "23514",
      detail: "Partition key of the failing row contains (block_number) = (96000005).",
    });
    const repos = failingWith(noPartition);
    await expect(repos.logs.insertMany([log])).rejects.toMatchObject({ name: "MissingPartitionError", blockNumber: 96_000_005, cause: noPartition });
    await expect(repos.transaction((tx) => tx.logs.insertMany([log]))).rejects.toMatchObject({ name: "MissingPartitionError" });
    const check = Object.assign(new Error("violates check constraint"), { code: "23514", constraint: "logs_legacy_range" });
    await expect(failingWith(check).transaction((tx) => tx.logs.insertMany([log]))).rejects.toMatchObject({
      name: "LegacyRangeViolation",
      table: "logs",
    });
  });

  it("every other error passes through as it was", async () => {
    const other = Object.assign(new Error("duplicate key"), { code: "23505" });
    await expect(failingWith(other).logs.insertMany([log])).rejects.toBe(other);
  });

  it("the partition seam exists only when the handle can open a dedicated session", () => {
    const exec: PgExecutor = { query: async () => ({ rows: [], rowCount: 0 }) };
    const without = createPgExplorerRepositories({ exec, withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec) } as never);
    expect(without.partitions).toBeUndefined();
    const opened: string[] = [];
    const withSession = createPgExplorerRepositories({
      exec,
      withTransaction: (fn: (e: PgExecutor) => Promise<unknown>) => fn(exec),
      withDedicatedSession: async (app: string, fn: (e: PgExecutor) => Promise<unknown>) => {
        opened.push(app);
        return fn(exec);
      },
    } as never);
    expect(withSession.partitions).toBeDefined();
    void withSession.partitions!.withMaintenance(async () => 1);
    expect(opened).toEqual(["nest-explorer-partmaint"]);
  });
});

describe("composite transaction/address-transfer cursors", () => {
  it("binds within-block indices for latest, from/to, all, and address transfers", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.latest(2, 900, 4);
    await repos.transactions.byAddress(ADDR, "from", 2, 900, 4);
    await repos.transactions.byAddress(ADDR, "to", 2, 900, 4);
    await repos.transactions.byAddress(ADDR, "all", 2, 900, 4);
    await repos.tokenTransfers.byAddress(ADDR, 2, 900, 7);
    // The retention floor binds last (0 here: no floors record).
    expect(statements[0].text).toContain("(block_number, tx_index) < ($1, $2)");
    expect(statements[0].params).toEqual([900, 4, 2, 0]);
    for (const statement of statements.slice(1, 4)) {
      expect(statement.text).toContain("(block_number, tx_index) < ($2, $3)");
      expect(statement.params).toEqual([ADDR, 900, 4, 2, 0]);
    }
    expect(statements[4].text).toContain("block_number <= $2 AND NOT (block_number = $2 AND log_index >= $3)");
    expect(statements[4].params).toEqual([ADDR, 900, 7, 2, 0]);
  });

  it("the captured address-transfer statement returns exactly the rows strictly before (block, logIndex)", async () => {
    // Executed against real SQLite, it must select what the row comparison
    // (block_number, log_index) < (900, 4) selects: the boundary block's lower
    // log indices, then older blocks, with a self-transfer once; a legacy
    // cursor (index 0) is `block_number < 900`; the floor still cuts.
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.byAddress(ADDR, 10, 900, 4);
    const env = makeEnv();
    const leg = (block: number, logIndex: number, from: string, to: string): StoredTokenTransfer => ({
      chainId: 4663, txHash: `0xt${block}_${logIndex}`, logIndex, blockNumber: block, ts: block, token: OTHER,
      from, to, amount: "1", decimals: 18, symbol: "TKN", name: "Token", isMint: 0, isBurn: 0,
    });
    await env.explorer.tokenTransfers.insertMany([
      leg(901, 0, ADDR, OTHER),
      leg(900, 5, ADDR, OTHER),
      leg(900, 4, OTHER, ADDR),
      leg(900, 3, OTHER, ADDR),
      leg(900, 2, ADDR, ADDR), // self-transfer: matches both probes
      leg(900, 1, ADDR, OTHER),
      leg(900, 0, OTHER, ADDR),
      leg(899, 7, ADDR, OTHER),
      leg(898, 0, OTHER, OTHER), // not this address
    ]);
    const run = (beforeLog: number, floor: number) =>
      (
        env.db.db
          .prepare(pgToSqlite(statements[0].text))
          .all({ p1: ADDR, p2: 900, p3: beforeLog, p4: 10, p5: floor }) as Array<{ block_number: number; log_index: number }>
      ).map((r) => `${r.block_number}:${r.log_index}`);

    expect(run(4, 0)).toEqual(["900:3", "900:2", "900:1", "900:0", "899:7"]);
    expect(run(0, 0)).toEqual(["899:7"]);
    expect(run(4, 900)).toEqual(["900:3", "900:2", "900:1", "900:0"]);
  });

  it("the captured bounded UNION includes lower same-block indices and deduplicates self-transfers", async () => {
    const { statements, repos } = fakeRepos();
    await repos.transactions.byAddress(ADDR, "all", 2, 900, 4);
    const env = makeEnv();
    await env.explorer.transactions.upsertMany([
      storedTx({ hash: "0xabove", blockNumber: 900, txIndex: 5 }),
      storedTx({ hash: "0xboundary", blockNumber: 900, txIndex: 4 }),
      storedTx({ hash: "0xlower", blockNumber: 900, txIndex: 3, to: ADDR }),
      storedTx({ hash: "0xolder", blockNumber: 899 }),
    ]);
    const rows = env.db.db.prepare(pgToSqlite(statements[0].text))
      .all({ p1: ADDR, p2: 900, p3: 4, p4: 2, p5: 0 }) as Array<{ hash: string }>;
    expect(rows.map(r => r.hash)).toEqual(["0xlower", "0xolder"]);
  });
});
