import { describe, expect, it } from "vitest";

import {
  assertLeafName,
  checkUpperLimits,
  EXPLORER_PARTITION_BLOCKS,
  LEAF_NAME_RE,
  leafCreationStatements,
  parseLeafName,
  regularLeafName,
  regularLeafRange,
} from "./partitionLayout";

describe("leaf names and the drop guard (design §1.6)", () => {
  it("W is one million blocks; leaves are <t>_pNNNN with NNNN = lo / W, four digits", () => {
    expect(EXPLORER_PARTITION_BLOCKS).toBe(1_000_000);
    expect(regularLeafName("logs", 85_000_000, EXPLORER_PARTITION_BLOCKS)).toBe("logs_p0085");
    expect(regularLeafName("transactions", 0, EXPLORER_PARTITION_BLOCKS)).toBe("transactions_p0000");
    expect(regularLeafName("native_transfers", 4_000_000, 50_000)).toBe("native_transfers_p0080");
    expect(regularLeafRange(85, EXPLORER_PARTITION_BLOCKS)).toEqual({ lo: 85_000_000, hi: 86_000_000 });
    expect(() => regularLeafName("logs", 85_000_001, EXPLORER_PARTITION_BLOCKS)).toThrow(/multiple/);
    expect(() => regularLeafName("logs", 10_000_000_000, EXPLORER_PARTITION_BLOCKS)).toThrow(/four digits/);
  });

  it("the regex matches exactly the design's names; <t>_tail and look-alikes do not", () => {
    for (const ok of ["logs_p0085", "token_transfers_legacy", "native_transfers_base", "transactions_p9999"]) {
      expect(LEAF_NAME_RE.test(ok)).toBe(true);
    }
    for (const no of [
      "logs_tail",
      "logs",
      "logs_p085",
      "logs_p00850",
      "logs_p0085_pkey",
      "nft_transfers_p0085",
      "public.logs_p0085",
      "logs_legacy; DROP TABLE blocks",
      "LOGS_P0085",
    ]) {
      expect(LEAF_NAME_RE.test(no)).toBe(false);
    }
    expect(parseLeafName("token_transfers_p0084")).toEqual({ table: "token_transfers", kind: "p", index: 84 });
    expect(parseLeafName("transactions_legacy")).toEqual({ table: "transactions", kind: "legacy", index: null });
    expect(parseLeafName("logs_tail")).toBeNull();
    expect(() => assertLeafName("logs_p0085", "transactions")).toThrow();
    expect(() => assertLeafName('x"; DROP TABLE logs; --')).toThrow();
  });
});

describe("leaf DDL (design §1.3)", () => {
  it("logs: LIKE the parent with defaults/storage/compression, the reloptions, the key, topic0 index, ATTACH", () => {
    expect(leafCreationStatements({ table: "logs", name: "logs_p0085", lo: 85_000_000, hi: 86_000_000 })).toEqual([
      "CREATE TABLE public.logs_p0085 (LIKE public.logs INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMPRESSION) " +
        "WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_cost_delay = 10, autovacuum_analyze_scale_factor = 0.1, autovacuum_analyze_threshold = 500000)",
      "ALTER TABLE public.logs_p0085 ADD CONSTRAINT logs_p0085_pkey PRIMARY KEY (block_number, log_index, tx_hash)",
      "CREATE INDEX logs_p0085_topic0_idx ON public.logs_p0085 (topic0, block_number)",
      "ALTER TABLE public.logs ATTACH PARTITION public.logs_p0085 FOR VALUES FROM (85000000) TO (86000000)",
    ]);
  });

  it("transactions: hash key, (block, tx_index), the partial unenriched index; the base leaf starts at MINVALUE", () => {
    const s = leafCreationStatements({ table: "transactions", name: "transactions_base", lo: null, hi: 82_000_000 });
    expect(s.slice(1)).toEqual([
      "ALTER TABLE public.transactions_base ADD CONSTRAINT transactions_base_pkey PRIMARY KEY (hash)",
      "CREATE INDEX transactions_base_block_idx ON public.transactions_base (block_number, tx_index)",
      "CREATE INDEX transactions_base_unenriched_idx ON public.transactions_base (block_number) WHERE gas_used IS NULL",
      "ALTER TABLE public.transactions ATTACH PARTITION public.transactions_base FOR VALUES FROM (MINVALUE) TO (82000000)",
    ]);
  });

  it("token_transfers and native_transfers: one append-ordered key each, nothing else", () => {
    expect(leafCreationStatements({ table: "token_transfers", name: "token_transfers_p0085", lo: 85e6, hi: 86e6 })).toHaveLength(3);
    expect(leafCreationStatements({ table: "native_transfers", name: "native_transfers_p0085", lo: 85e6, hi: 86e6 })[1]).toBe(
      "ALTER TABLE public.native_transfers_p0085 ADD CONSTRAINT native_transfers_p0085_pkey PRIMARY KEY (block_number, tx_hash)",
    );
  });

  it("never a name outside the leaf regex, nor one of another table", () => {
    expect(() => leafCreationStatements({ table: "logs", name: "logs", lo: 1, hi: 2 })).toThrow();
    expect(() => leafCreationStatements({ table: "logs", name: "transactions_p0001", lo: 1e6, hi: 2e6 })).toThrow();
  });
});

describe("checkUpperLimits", () => {
  it("reads the bound of the CHECK DETACH adds and of the cutover's legacy_range, as 16.14 prints them", () => {
    expect(
      checkUpperLimits([
        "CHECK (((block_number IS NOT NULL) AND (block_number >= '85000000'::bigint) AND (block_number < '86000000'::bigint)))",
      ]),
    ).toEqual([86_000_000]);
    expect(checkUpperLimits(["CHECK (((block_number IS NOT NULL) AND (block_number < '85000000'::bigint)))"])).toEqual([85_000_000]);
    expect(checkUpperLimits(["CHECK ((block_number < 84000000))", "CHECK ((block_number < 84000000)) NOT VALID"])).toEqual([
      84_000_000, 84_000_000,
    ]);
    expect(checkUpperLimits(["CHECK ((block_number >= 1))", "CHECK ((ts < 5))"])).toEqual([]);
  });
});
