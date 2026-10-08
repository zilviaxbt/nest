import { describe, expect, it } from "vitest";

import type { IngestGapRow } from "../interfaces";
import {
  owedThroughBlock,
  parseConfirmedQuery,
  reservesConfirmed,
  ROUTINE_SKIP_MAX_AGE_SECONDS,
  ROUTINE_SKIP_MAX_BLOCKS,
} from "./pairReserveGate";

const POOL = "0x36156b5b9221e90053ef1189404f967c6d3af710";
const FACTORY = "0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f";

describe("owedThroughBlock", () => {
  const NOW = 1_791_500_000;
  const DAY = 86_400;
  const row = (
    fromBlock: number,
    toBlock: number,
    ageSeconds: number,
    status: IngestGapRow["status"] = "pending",
  ): IngestGapRow => ({ fromBlock, toBlock, createdTs: NOW - ageSeconds, status });
  // The newest range owed on production on 2026-10-07, recorded days earlier.
  const OLDER = row(78_440_000, 78_450_610, 3 * DAY);

  it("is the last block any unresolved gap reaches, whatever the row order", () => {
    expect(
      owedThroughBlock([row(68_545_850, 68_566_750, 20 * DAY), OLDER, row(51_000_000, 51_231_449, 30 * DAY, "parked")], NOW),
    ).toBe(78_450_610);
  });

  it("is null when nothing is owed", () => {
    expect(owedThroughBlock([], NOW)).toBeNull();
  });

  it("leaves out a routine skip-ahead: pending, under two hours old, at most an hour of chain", () => {
    // LogPoller's skip during a slow stretch near the head, [cursor, target - 400].
    // Counted, it would gate every pool that has not traded since.
    const skip = row(82_860_000, 82_866_000, 60);
    expect(owedThroughBlock([OLDER, skip], NOW)).toBe(78_450_610);
    expect(owedThroughBlock([skip], NOW)).toBeNull();
    expect(owedThroughBlock([OLDER, row(82_860_000, 82_860_000 + ROUTINE_SKIP_MAX_BLOCKS - 1, ROUTINE_SKIP_MAX_AGE_SECONDS - 1)], NOW)).toBe(
      78_450_610,
    );
  });

  it("counts a skip once it is two hours old, longer than an hour of chain, or parked", () => {
    expect(owedThroughBlock([OLDER, row(82_860_000, 82_866_000, ROUTINE_SKIP_MAX_AGE_SECONDS)], NOW)).toBe(82_866_000);
    expect(owedThroughBlock([OLDER, row(82_860_000, 82_860_000 + ROUTINE_SKIP_MAX_BLOCKS, 60)], NOW)).toBe(
      82_860_000 + ROUTINE_SKIP_MAX_BLOCKS,
    );
    expect(owedThroughBlock([OLDER, row(82_860_000, 82_866_000, 60, "parked")], NOW)).toBe(82_866_000);
  });
});

describe("reservesConfirmed", () => {
  it("never confirms a pool that names itself as its factory, in any case", () => {
    expect(reservesConfirmed({ address: POOL, factory: POOL, lastBlock: 90 }, null)).toBe(false);
    expect(reservesConfirmed({ address: POOL, factory: POOL.toUpperCase().replace("0X", "0x"), lastBlock: 90 }, 10)).toBe(false);
  });

  it("confirms a pool only when its last event comes after every owed block", () => {
    const at = (lastBlock: number) => ({ address: POOL, factory: FACTORY, lastBlock });
    // POKE on production: last seen at 68,545,722, its liquidity pulled at
    // 68,547,829 inside the pending gap 68,545,850-68,566,750.
    expect(reservesConfirmed(at(68_545_722), 78_450_610)).toBe(false);
    expect(reservesConfirmed(at(78_450_610), 78_450_610)).toBe(false);
    expect(reservesConfirmed(at(78_450_611), 78_450_610)).toBe(true);
    expect(reservesConfirmed(at(1), null)).toBe(true);
  });
});

describe("parseConfirmedQuery", () => {
  it("is off when the parameter is absent, blank or 0", () => {
    expect(parseConfirmedQuery(undefined)).toBe(false);
    expect(parseConfirmedQuery("")).toBe(false);
    expect(parseConfirmedQuery("0")).toBe(false);
  });

  it("is on for 1", () => {
    expect(parseConfirmedQuery("1")).toBe(true);
    expect(parseConfirmedQuery(" 1 ")).toBe(true);
  });

  it("refuses anything else, so junk values never mint cache entries", () => {
    for (const raw of ["true", "yes", "2", "01", ["1", "1"], { a: "1" }]) {
      expect(parseConfirmedQuery(raw)).toBeNull();
    }
  });
});
