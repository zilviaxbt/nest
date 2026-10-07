import { describe, expect, it } from "vitest";

import { makeEnv, topic, uint } from "../../../test/kit";
import type { StoredLog, StoredNft1155Transfer, StoredNftTransfer } from "../../../types";
import type { PgExecutor } from "../../PgDatabase";
import {
  TRANSFER_BATCH_TOPIC,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_TOPIC,
} from "../../../indexers/core/decode";
import { aggregate1155Deltas, coalesceNftOwnership } from "./NftRepository";
import { createPgExplorerRepositories } from "./PgExplorerRepositories";

const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dead";
const WALLET_A = "0x1111111111111111111111111111111111111111";
const WALLET_B = "0x2222222222222222222222222222222222222222";
const NFT = "0x4444444444444444444444444444444444444444";

function transfer(over: Partial<StoredNftTransfer>): StoredNftTransfer {
  return {
    txHash: "0xtx1",
    logIndex: 0,
    blockNumber: 10,
    ts: 1_000,
    contract: NFT,
    tokenId: "1",
    from: ZERO,
    to: WALLET_A,
    ...over,
  };
}

describe("NftRepository (SQLite behavior)", () => {
  it("derives latest-wins ownership regardless of write order", async () => {
    const { explorer } = makeEnv();
    // Scrambled: the newest transfer (block 12) lands FIRST; older writes after
    // it must be rejected by the upsert guard, not clobber the owner.
    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xt3", blockNumber: 12, logIndex: 1, from: WALLET_B, to: WALLET_A, ts: 3 }),
    ]);
    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xt1", blockNumber: 10, logIndex: 0, from: ZERO, to: WALLET_B, ts: 1 }),
      transfer({ txHash: "0xt2", blockNumber: 12, logIndex: 0, from: WALLET_B, to: WALLET_B, ts: 2 }),
    ]);

    const token = await explorer.nft.getToken(NFT, "1");
    expect(token?.owner).toBe(WALLET_A);
    expect(token?.lastBlock).toBe(12);
    expect(token?.lastLogIndex).toBe(1);

    // Same-block ties break on log_index: a later log in the same block wins.
    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xt4", blockNumber: 12, logIndex: 5, from: WALLET_A, to: WALLET_B, ts: 3 }),
    ]);
    expect((await explorer.nft.getToken(NFT, "1"))?.owner).toBe(WALLET_B);
  });

  it("is idempotent under full re-runs (INSERT OR IGNORE + guarded upsert)", async () => {
    const { explorer } = makeEnv();
    const rows = [
      transfer({ txHash: "0xt1", blockNumber: 10, logIndex: 0, to: WALLET_A }),
      transfer({ txHash: "0xt2", blockNumber: 11, logIndex: 0, from: WALLET_A, to: WALLET_B }),
    ];
    await explorer.nft.upsertTransfers(rows);
    await explorer.nft.upsertTransfers(rows); // replay — e.g. backfill re-run

    expect(await explorer.nft.count()).toBe(2);
    expect((await explorer.nft.getToken(NFT, "1"))?.owner).toBe(WALLET_B);
  });

  it("treats mints and burns as honest ownership: burn address owns burned tokens", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xmint", blockNumber: 10, from: ZERO, to: WALLET_A }),
      transfer({ txHash: "0xburn", blockNumber: 11, from: WALLET_A, to: DEAD }),
      transfer({ txHash: "0xmint2", blockNumber: 10, tokenId: "2", from: ZERO, to: WALLET_B }),
    ]);

    expect((await explorer.nft.getToken(NFT, "1"))?.owner).toBe(DEAD);
    // Burned token still counts as a token; the burn address is never a holder.
    const stats = await explorer.nft.collectionStats(NFT);
    expect(stats.tokenCount).toBe(2);
    expect(stats.holderCount).toBe(1); // only WALLET_B
    expect(stats.transferCount).toBe(3);
  });

  it("keeps cached metadata across ownership updates", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsertTransfers([transfer({ blockNumber: 10, to: WALLET_A })]);
    await explorer.nft.setMetadata(NFT, "1", "https://x/1.png", "https://x/1.png", 123);

    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xt2", blockNumber: 11, from: WALLET_A, to: WALLET_B }),
    ]);
    const token = await explorer.nft.getToken(NFT, "1");
    expect(token?.owner).toBe(WALLET_B);
    expect(token?.tokenUri).toBe("https://x/1.png");
    expect(token?.metadataFetchedTs).toBe(123);
  });

  it("pages a wallet's tokens newest-acquired first", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xa", tokenId: "1", blockNumber: 10, logIndex: 0, to: WALLET_A, ts: 1 }),
      transfer({ txHash: "0xb", tokenId: "2", blockNumber: 12, logIndex: 0, to: WALLET_A, ts: 3 }),
      transfer({ txHash: "0xc", tokenId: "3", blockNumber: 11, logIndex: 0, to: WALLET_A, ts: 2 }),
      transfer({ txHash: "0xd", tokenId: "4", blockNumber: 13, logIndex: 0, to: WALLET_B, ts: 4 }),
    ]);

    const page1 = await explorer.nft.tokensByOwner(WALLET_A, 2, 0);
    expect(page1.map((t) => t.tokenId)).toEqual(["2", "3"]);
    const page2 = await explorer.nft.tokensByOwner(WALLET_A, 2, 2);
    expect(page2.map((t) => t.tokenId)).toEqual(["1"]);
    expect(await explorer.nft.countByOwner(WALLET_A)).toBe(3);
    expect(await explorer.nft.hasActivity(NFT)).toBe(true);
    expect(await explorer.nft.hasActivity(WALLET_B)).toBe(false);
  });

  it("reads only 4-topic Transfer logs from the range (backfill source)", async () => {
    const { explorer } = makeEnv();
    const base: StoredLog = {
      txHash: "0xl1",
      logIndex: 0,
      blockNumber: 10,
      ts: 1,
      address: NFT,
      topic0: TRANSFER_TOPIC,
      topic1: topic(ZERO),
      topic2: topic(WALLET_A),
      topic3: uint(7n),
      data: "0x",
      eventName: "Transfer",
      decoded: null,
      decoder: null,
    };
    await explorer.logs.insertMany([
      base, // ERC-721 (4 topics)
      { ...base, txHash: "0xl2", topic3: null, data: uint(500n) }, // ERC-20 (3 topics)
      { ...base, txHash: "0xl3", topic0: "0xother" }, // unrelated event w/ topic3
      { ...base, txHash: "0xl4", blockNumber: 99 }, // outside range
    ]);

    const rows = await explorer.nft.transferLogsInRange(TRANSFER_TOPIC, 0, 50);
    expect(rows).toHaveLength(1);
    expect(rows[0].txHash).toBe("0xl1");
    expect(rows[0].topic3).toBe(uint(7n));
  });
});

function transfer1155(over: Partial<StoredNft1155Transfer>): StoredNft1155Transfer {
  return {
    txHash: "0x1155tx",
    logIndex: 0,
    transferIndex: 0,
    blockNumber: 10,
    ts: 1_000,
    contract: NFT,
    tokenId: "1",
    from: ZERO,
    to: WALLET_A,
    amount: "5",
    ...over,
  };
}

describe("NftRepository ERC-1155 (SQLite behavior)", () => {
  it("applies balance deltas ONLY for genuinely new legs (replay double-count guard)", async () => {
    const { explorer } = makeEnv();
    const rows = [
      transfer1155({ txHash: "0xa", blockNumber: 10, amount: "10" }),
      transfer1155({ txHash: "0xb", blockNumber: 11, from: WALLET_A, to: WALLET_B, amount: "4" }),
    ];
    const first = await explorer.nft.upsert1155Transfers(rows);
    expect(first.inserted).toBe(2);

    // Replay the exact same batch — e.g. a backfill chunk overlapping the live
    // window. Zero fresh legs ⇒ zero delta application ⇒ balances unchanged.
    const replay = await explorer.nft.upsert1155Transfers(rows);
    expect(replay.inserted).toBe(0);

    expect(await explorer.nft.count1155()).toBe(2);
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.amount).toBe("6");
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_B))?.amount).toBe("4");
  });

  it("does BigInt amount math exactly, far past Number precision", async () => {
    const { explorer } = makeEnv();
    const big = 2n ** 128n; // 340282366920938463463374607431768211456
    await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xa", blockNumber: 10, amount: big.toString() }),
      transfer1155({ txHash: "0xb", blockNumber: 11, logIndex: 1, amount: "3" }),
      transfer1155({ txHash: "0xc", blockNumber: 12, from: WALLET_A, to: WALLET_B, amount: "1" }),
    ]);
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.amount).toBe(
      (big + 2n).toString(),
    );
  });

  it("expands batch legs independently: same (tx, log) with distinct transfer_index", async () => {
    const { explorer } = makeEnv();
    const res = await explorer.nft.upsert1155Transfers([
      transfer1155({ transferIndex: 0, tokenId: "1", amount: "2" }),
      transfer1155({ transferIndex: 1, tokenId: "2", amount: "7" }),
    ]);
    expect(res.inserted).toBe(2);
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.amount).toBe("2");
    expect((await explorer.nft.get1155Balance(NFT, "2", WALLET_A))?.amount).toBe("7");
  });

  it("mints/burns adjust one side: burn addresses never accrue balance rows", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xmint", blockNumber: 10, from: ZERO, to: WALLET_A, amount: "10" }),
      transfer1155({ txHash: "0xburn", blockNumber: 11, from: WALLET_A, to: DEAD, amount: "4" }),
    ]);
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.amount).toBe("6");
    expect(await explorer.nft.get1155Balance(NFT, "1", ZERO)).toBeUndefined();
    expect(await explorer.nft.get1155Balance(NFT, "1", DEAD)).toBeUndefined();
  });

  it("clamps negative balances at the read boundary and reports them, never throws", async () => {
    const { explorer } = makeEnv();
    // Bad data: a spend with no mint behind it.
    const res = await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xbad", from: WALLET_A, to: WALLET_B, amount: "9" }),
    ]);
    expect(res.negativeBalances).toBe(1);
    // Served amount is clamped to "0"; the holding is hidden from listings.
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.amount).toBe("0");
    expect(await explorer.nft.holdings1155ByOwner(WALLET_A, 10)).toHaveLength(0);
    expect(await explorer.nft.count1155Negative()).toBe(1);
  });

  it("keeps the raw sum commutative: a backward replay (spend before mint) nets exactly", async () => {
    const { explorer } = makeEnv();
    // Backward chunk order, the NftBackfiller reality: block 20's spend first.
    const spend = await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xspend", blockNumber: 20, from: WALLET_A, to: WALLET_B, amount: "10" }),
    ]);
    expect(spend.negativeBalances).toBe(1); // transient — expected mid-walk
    await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xmint", blockNumber: 10, from: ZERO, to: WALLET_A, amount: "10" }),
    ]);
    // A write-time clamp would have fabricated 10 for WALLET_A here.
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.amount).toBe("0");
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_B))?.amount).toBe("10");
    expect(await explorer.nft.count1155Negative()).toBe(0);
  });

  it("pages positive holdings newest-touched first and counts them", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xa", tokenId: "1", blockNumber: 10, amount: "1" }),
      transfer1155({ txHash: "0xb", tokenId: "2", blockNumber: 12, amount: "2" }),
      transfer1155({ txHash: "0xc", tokenId: "3", blockNumber: 11, amount: "3" }),
      transfer1155({ txHash: "0xd", tokenId: "4", blockNumber: 13, to: WALLET_B, amount: "4" }),
    ]);
    const page1 = await explorer.nft.holdings1155ByOwner(WALLET_A, 2, 0);
    expect(page1.map((b) => b.tokenId)).toEqual(["2", "3"]);
    const page2 = await explorer.nft.holdings1155ByOwner(WALLET_A, 2, 2);
    expect(page2.map((b) => b.tokenId)).toEqual(["1"]);
    expect(await explorer.nft.count1155ByOwner(WALLET_A)).toBe(3);
    expect(await explorer.nft.has1155Activity(NFT)).toBe(true);
    expect(await explorer.nft.has1155Activity(WALLET_B)).toBe(false);
  });

  it("caches uri(id) metadata per token and serves it through holdings", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsert1155Transfers([transfer1155({})]);
    await explorer.nft.set1155Metadata(NFT, "1", "https://x/1.png", "https://x/1.png", 123);
    const [holding] = await explorer.nft.holdings1155ByOwner(WALLET_A, 10);
    expect(holding.tokenUri).toBe("https://x/1.png");
    expect(holding.metadataFetchedTs).toBe(123);
    // Metadata survives further balance churn (separate per-token table).
    await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xmore", blockNumber: 20, amount: "1" }),
    ]);
    expect((await explorer.nft.get1155Balance(NFT, "1", WALLET_A))?.tokenUri).toBe("https://x/1.png");
  });

  it("aggregates collection stats from balances and transfer legs", async () => {
    const { explorer } = makeEnv();
    await explorer.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xa", tokenId: "1", blockNumber: 10, to: WALLET_A, amount: "5" }),
      transfer1155({ txHash: "0xb", tokenId: "2", blockNumber: 11, to: WALLET_B, amount: "5" }),
      transfer1155({ txHash: "0xc", tokenId: "1", blockNumber: 12, from: WALLET_A, to: DEAD, amount: "5" }),
    ]);
    const stats = await explorer.nft.collection1155Stats(NFT);
    expect(stats.tokenCount).toBe(2);
    expect(stats.holderCount).toBe(1); // WALLET_A's token 1 fully burned
    expect(stats.transferCount).toBe(3);
  });

  it("reads only TransferSingle/TransferBatch logs from the range (backfill source)", async () => {
    const { explorer } = makeEnv();
    const base: StoredLog = {
      txHash: "0xl1",
      logIndex: 0,
      blockNumber: 10,
      ts: 1,
      address: NFT,
      topic0: TRANSFER_SINGLE_TOPIC,
      topic1: topic(WALLET_A), // operator
      topic2: topic(ZERO),
      topic3: topic(WALLET_A),
      data: uint(7n) + uint(2n).slice(2),
      eventName: "TransferSingle",
      decoded: null,
      decoder: null,
    };
    await explorer.logs.insertMany([
      base,
      { ...base, txHash: "0xl2", topic0: TRANSFER_BATCH_TOPIC },
      { ...base, txHash: "0xl3", topic0: TRANSFER_TOPIC }, // 721/20 — excluded
      { ...base, txHash: "0xl4", blockNumber: 99 }, // outside range
    ]);
    const rows = await explorer.nft.transfer1155LogsInRange(
      TRANSFER_SINGLE_TOPIC,
      TRANSFER_BATCH_TOPIC,
      0,
      50,
    );
    expect(rows.map((r) => r.txHash).sort()).toEqual(["0xl1", "0xl2"]);
    expect(rows[0].data).toBe(base.data);
  });
});

describe("NFT transfer listings — composite (block, logIndex) cursor", () => {
  it("pages a same-block mint burst completely and honors the legacy cursor", async () => {
    const { explorer } = makeEnv();
    // 5 transfers in ONE block — more than a page. The legacy bare-block
    // cursor could never see past the first page of this block.
    await explorer.nft.upsertTransfers(
      [0, 1, 2, 3, 4].map((i) =>
        transfer({ txHash: `0xt${i}`, blockNumber: 10, logIndex: i, tokenId: String(i) }),
      ),
    );
    await explorer.nft.upsertTransfers([
      transfer({ txHash: "0xolder", blockNumber: 9, logIndex: 0, tokenId: "9" }),
    ]);

    const seen: string[] = [];
    let before = Number.MAX_SAFE_INTEGER;
    let beforeLog = 0;
    for (;;) {
      const page = await explorer.nft.transfersByContract(NFT, 2, before, beforeLog);
      if (page.length === 0) break;
      seen.push(...page.map((t) => t.txHash));
      before = page[page.length - 1].blockNumber;
      beforeLog = page[page.length - 1].logIndex;
    }
    expect(seen).toEqual(["0xt4", "0xt3", "0xt2", "0xt1", "0xt0", "0xolder"]);

    // Legacy numeric cursor (beforeLog omitted) still behaves like block < b.
    const legacy = await explorer.nft.transfersByContract(NFT, 10, 10);
    expect(legacy.map((t) => t.txHash)).toEqual(["0xolder"]);
  });
});

describe("coalesceNftOwnership", () => {
  it("keeps only the highest (block, logIndex) write per (contract, tokenId)", () => {
    const out = coalesceNftOwnership([
      transfer({ txHash: "0xa", blockNumber: 10, logIndex: 3, to: WALLET_A }),
      transfer({ txHash: "0xb", blockNumber: 10, logIndex: 5, to: WALLET_B }),
      transfer({ txHash: "0xc", blockNumber: 9, logIndex: 9, to: DEAD }),
      transfer({ txHash: "0xd", tokenId: "2", blockNumber: 1, logIndex: 0, to: WALLET_A }),
    ]);
    expect(out).toHaveLength(2);
    expect(out.find((r) => r.tokenId === "1")?.to).toBe(WALLET_B);
    expect(out.find((r) => r.tokenId === "2")?.to).toBe(WALLET_A);
  });
});

// ---------------------------------------------------------------------------
// Pg twin — fake executor pins the SQL shape (no Postgres runs here).
// ---------------------------------------------------------------------------

function fakeRepos() {
  const statements: Array<{ text: string; params: unknown[] }> = [];
  const results: unknown[][] = [];
  const exec: PgExecutor = {
    query: async <T>(text: string, params?: readonly unknown[]) => {
      // The retention-floor meta read (no floors here) is not what these pin.
      if (text.startsWith("SELECT key, value FROM meta WHERE key = ANY(")) return { rows: [] as T[], rowCount: 0 };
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

describe("PgNftRepository (SQL shape)", () => {
  it("writes transfers idempotently and ownership with the latest-wins guard", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nft.upsertTransfers([
      transfer({ txHash: "0xa", blockNumber: 10, logIndex: 0, to: WALLET_A }),
      transfer({ txHash: "0xb", blockNumber: 12, logIndex: 1, to: WALLET_B }),
    ]);

    expect(statements).toHaveLength(2);
    expect(statements[0].text).toContain("INSERT INTO nft_transfers");
    expect(statements[0].text).toContain("ON CONFLICT(tx_hash, log_index) DO NOTHING");

    const ownership = statements[1].text;
    expect(ownership).toContain("INSERT INTO nft_tokens");
    expect(ownership).toContain("ON CONFLICT(contract, token_id) DO UPDATE");
    // The stale-write rejection guard — ownership may only move forward.
    expect(ownership).toContain("WHERE excluded.last_block > nft_tokens.last_block");
    expect(ownership).toContain("excluded.last_log_index >= nft_tokens.last_log_index");
    // Coalesced: one tuple for tokenId 1 (the block-12 write), so a single
    // statement never touches the same conflict target twice.
    expect(statements[1].params.filter((p) => p === "0xb").length).toBe(0); // tx hash not in ownership tuple
    expect(statements[1].params).toContain(WALLET_B);
    expect(statements[1].params).not.toContain(WALLET_A);
  });

  it("pages wallet tokens newest-acquired first with LIMIT/OFFSET", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nft.tokensByOwner(WALLET_A.toUpperCase(), 24, 48);
    expect(statements[0].text).toContain(
      "ORDER BY last_block DESC, last_log_index DESC LIMIT $2 OFFSET $3",
    );
    expect(statements[0].params).toEqual([WALLET_A, 24, 48]);
  });

  it("excludes burn addresses from the holder count", async () => {
    const { statements, results, repos } = fakeRepos();
    results.push([{ c: "3" }], [{ c: "5" }], [{ c: "9" }]);
    const stats = await repos.nft.collectionStats(NFT);
    const holderSql = statements.find((s) => s.text.includes("COUNT(DISTINCT owner)"))!;
    expect(holderSql.text).toContain("owner <> ALL($2)");
    expect(holderSql.params[1]).toEqual([ZERO, DEAD]);
    expect(stats).toEqual({ holderCount: 3, tokenCount: 5, transferCount: 9 });
  });

  it("reads backfill source logs by topic0 + topic3 presence + block range", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nft.transferLogsInRange(TRANSFER_TOPIC, 100, 200);
    expect(statements[0].text).toContain("topic0=$1 AND topic3 IS NOT NULL AND block_number BETWEEN $2 AND $3");
    expect(statements[0].params).toEqual([TRANSFER_TOPIC, 100, 200]);
  });

  it("pages transfers with a row-value (block, log_index) tuple comparison", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nft.transfersByContract(NFT, 25, 100, 7);
    expect(statements[0].text).toContain("(block_number, log_index) < ($2, $3)");
    expect(statements[0].params).toEqual([NFT, 100, 7, 25]);
    // Legacy call: log index defaults to 0 ⇒ tuple < (b, 0) ≡ block < b.
    await repos.nft.transfersByContract(NFT, 25, 100);
    expect(statements[1].params).toEqual([NFT, 100, 0, 25]);
  });

  it("inserts 1155 legs with RETURNING and feeds only fresh legs into additive balances", async () => {
    const { statements, results, repos } = fakeRepos();
    // First statement (leg insert) returns ONE of the two legs as fresh.
    results.push([{ tx_hash: "0xa", log_index: 0, transfer_index: 0 }]);
    const res = await repos.nft.upsert1155Transfers([
      transfer1155({ txHash: "0xa", blockNumber: 10, amount: "5" }),
      transfer1155({ txHash: "0xb", blockNumber: 11, amount: "7" }), // replayed dup
    ]);

    const insert = statements[0].text;
    expect(insert).toContain("INSERT INTO nft_1155_transfers");
    expect(insert).toContain("ON CONFLICT(tx_hash, log_index, transfer_index) DO NOTHING");
    expect(insert).toContain("RETURNING tx_hash, log_index, transfer_index");

    const balance = statements[1].text;
    expect(balance).toContain("INSERT INTO nft_1155_balances");
    // Additive numeric (exact decimal) SQL math with NO write-time clamp —
    // deltas must stay commutative for the backward backfill walk.
    expect(balance).toContain(
      "amount = (nft_1155_balances.amount::numeric + excluded.amount::numeric)::text",
    );
    expect(balance).not.toContain("GREATEST(nft_1155_balances.amount");
    // Only the fresh leg's delta (5) is present; the dup's 7 must not be.
    expect(statements[1].params).toContain("5");
    expect(statements[1].params).not.toContain("7");

    // Negative diagnostic runs over the touched keys.
    expect(statements[2].text).toContain("amount::numeric < 0");
    expect(res.inserted).toBe(1);
  });

  it("serves positive holdings joined with the per-token metadata cache", async () => {
    const { statements, repos } = fakeRepos();
    await repos.nft.holdings1155ByOwner(WALLET_A.toUpperCase(), 24, 48);
    const sql = statements[0].text;
    expect(sql).toContain("LEFT JOIN nft_1155_tokens");
    expect(sql).toContain("b.amount::numeric > 0");
    expect(sql).toContain("ORDER BY b.last_block DESC, b.last_log_index DESC");
    expect(statements[0].params).toEqual([WALLET_A, 24, 48]);
  });
});

describe("PgTokenTransferRepository (SQL shape)", () => {
  it("pages token transfers with a row-value tuple; legacy cursor maps to (b, 0)", async () => {
    const { statements, repos } = fakeRepos();
    await repos.tokenTransfers.byToken(NFT, 25, 100, 3);
    expect(statements[0].text).toContain("(block_number, log_index) < ($2, $3)");
    // $5 is the retention floor (none here); the cursor's block bound is
    // spelled out too, because a row comparison does not prune partitions.
    expect(statements[0].text).toContain("AND block_number >= $5 AND block_number <= $2");
    expect(statements[0].params).toEqual([NFT, 100, 3, 25, 0]);
    await repos.tokenTransfers.byToken(NFT, 25, 100);
    expect(statements[1].params).toEqual([NFT, 100, 0, 25, 0]);
  });
});

describe("aggregate1155Deltas", () => {
  it("nets per-key BigInt deltas, skips burn-address sides, tracks last position", () => {
    const out = aggregate1155Deltas([
      transfer1155({ txHash: "0xa", blockNumber: 10, logIndex: 1, from: ZERO, to: WALLET_A, amount: "10" }),
      transfer1155({ txHash: "0xb", blockNumber: 12, logIndex: 0, from: WALLET_A, to: WALLET_B, amount: "4" }),
      transfer1155({ txHash: "0xc", blockNumber: 11, logIndex: 5, from: WALLET_A, to: DEAD, amount: "1" }),
    ]);
    const byOwner = new Map(out.map((d) => [d.owner, d]));
    expect(byOwner.get(WALLET_A)?.delta).toBe(5n); // +10 -4 -1
    expect(byOwner.get(WALLET_A)?.lastBlock).toBe(12);
    expect(byOwner.get(WALLET_B)?.delta).toBe(4n);
    expect(byOwner.has(ZERO)).toBe(false);
    expect(byOwner.has(DEAD)).toBe(false);
  });

  it("drops zero-amount/unparseable legs but keeps fully-netted keys as zero-delta rows", () => {
    const out = aggregate1155Deltas([
      transfer1155({ txHash: "0xa", amount: "0" }),
      transfer1155({ txHash: "0xb", from: WALLET_A, to: WALLET_A, amount: "9" }), // self ⇒ nets 0
      transfer1155({ txHash: "0xc", amount: "not-a-number" }),
    ]);
    // The self-send nets to 0 but still yields a row — the token stays
    // honestly "tracked" (collection stats) even when a batch nets flat.
    expect(out).toHaveLength(1);
    expect(out[0].owner).toBe(WALLET_A);
    expect(out[0].delta).toBe(0n);
  });
});
