import { describe, expect, it } from "vitest";

import {
  classifyPartitionWriteError,
  isPartitionGateError,
  LegacyRangeViolation,
  MissingPartitionError,
} from "./partitionErrors";

/**
 * Amendment A8: two failures share SQLSTATE 23514 and are told apart by the
 * error's `constraint` field and message, exactly as node-postgres surfaces
 * them (fields captured from PostgreSQL 16.14).
 */

const noPartition = {
  code: "23514",
  constraint: undefined,
  table: "logs",
  schema: "public",
  message: 'no partition of relation "logs" found for row',
  detail: "Partition key of the failing row contains (block_number) = (99000001).",
};
const legacyRange = {
  code: "23514",
  constraint: "token_transfers_legacy_range",
  table: "token_transfers",
  message: 'new row for relation "token_transfers" violates check constraint "token_transfers_legacy_range"',
  detail: "Failing row contains (...).",
};

describe("classifyPartitionWriteError (amendment A8)", () => {
  it("constraint <t>_legacy_range: LegacyRangeViolation for that table", () => {
    const e = classifyPartitionWriteError(legacyRange);
    expect(e).toBeInstanceOf(LegacyRangeViolation);
    expect(e).toMatchObject({ table: "token_transfers", constraint: "token_transfers_legacy_range" });
    expect((e as Error).cause).toBe(legacyRange);
    expect(isPartitionGateError(e)).toBe(true);
  });

  it("no constraint and the no-partition message: MissingPartitionError with the block from the detail", () => {
    const e = classifyPartitionWriteError(noPartition);
    expect(e).toBeInstanceOf(MissingPartitionError);
    expect(e).toMatchObject({ table: "logs", blockNumber: 99_000_001 });
    expect((e as Error).message).toContain("99000001");
    expect(classifyPartitionWriteError({ ...noPartition, detail: undefined })).toMatchObject({ blockNumber: null });
  });

  it("any other 23514 is an ordinary failure", () => {
    // A direct leaf update that leaves its bound reports no constraint and another message.
    expect(
      classifyPartitionWriteError({
        code: "23514",
        constraint: undefined,
        table: "logs_p0085",
        message: 'new row for relation "logs_p0085" violates partition constraint',
      }),
    ).toBeNull();
    // Another CHECK, including one named like a leaf's.
    expect(classifyPartitionWriteError({ ...legacyRange, constraint: "other_t_check" })).toBeNull();
    expect(classifyPartitionWriteError({ ...legacyRange, constraint: "logs_p0085_legacy_range" })).toBeNull();
    expect(classifyPartitionWriteError({ ...legacyRange, constraint: "nft_transfers_legacy_range" })).toBeNull();
    // The no-partition message WITH a constraint is not the routing failure.
    expect(classifyPartitionWriteError({ ...noPartition, constraint: "x" })).toBeNull();
  });

  it("other codes and non-errors pass through; a typed error maps to itself", () => {
    expect(classifyPartitionWriteError({ ...noPartition, code: "23505" })).toBeNull();
    expect(classifyPartitionWriteError(new Error('no partition of relation "logs" found for row'))).toBeNull();
    expect(classifyPartitionWriteError(null)).toBeNull();
    expect(classifyPartitionWriteError("23514")).toBeNull();
    const typed = classifyPartitionWriteError(noPartition)!;
    expect(classifyPartitionWriteError(typed)).toBe(typed);
    expect(isPartitionGateError(new Error("x"))).toBe(false);
  });
});
