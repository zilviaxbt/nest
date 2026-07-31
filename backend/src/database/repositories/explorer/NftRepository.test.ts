import { describe, expect, it } from "vitest";

import { makeEnv, topic, uint } from "../../../test/kit";
import type { StoredLog, StoredNftTransfer } from "../../../types";
import type { PgExecutor } from "../../PgDatabase";
import { TRANSFER_TOPIC } from "../../../indexers/core/decode";
import { coalesceNftOwnership } from "./NftRepository";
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
    await explorer.logs.upsertMany([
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
});
