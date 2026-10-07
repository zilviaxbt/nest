import { describe, expect, it } from "vitest";

import { makeEnv } from "../../../test/kit";
import type { PgExecutor } from "../../PgDatabase";
import type { AddressRelationship, StoredNft1155Transfer, StoredNftTransfer, StoredTokenTransfer, StoredTransaction } from "../../../types";
import { BalanceDeltaAccumulator } from "./balanceDeltas";
import { createPgExplorerRepositories, mergeCreationsByAddress } from "./PgExplorerRepositories";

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

  it("insertMany stores rows only: same conflict clause, nothing read back, no meta read, no balance write", async () => {
    // The delta used to ride this statement's RETURNING, gated on
    // balances:covered_from — which dropped the deltas of a late heal whose
    // ts had fallen below the line. Rows are unchanged; deltas moved out.
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.insertMany([transfer("0xa", 50), transfer("0xb", 500)]);

    expect(statements).toHaveLength(1);
    const sql = norm(statements[0].text);
    expect(sql).toContain("INSERT INTO token_transfers");
    expect(sql).toContain("ON CONFLICT(tx_hash, log_index) DO NOTHING");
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
