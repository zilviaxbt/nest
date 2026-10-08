import { describe, expect, it } from "vitest";

import { owedThroughBlock, parseConfirmedQuery, reservesConfirmed } from "./pairReserveGate";

const POOL = "0x36156b5b9221e90053ef1189404f967c6d3af710";
const FACTORY = "0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f";

describe("owedThroughBlock", () => {
  it("is the last block any unresolved gap reaches, whatever the row order", () => {
    expect(owedThroughBlock([{ toBlock: 68_566_750 }, { toBlock: 78_450_610 }, { toBlock: 51_231_449 }])).toBe(78_450_610);
  });

  it("is null when nothing is owed", () => {
    expect(owedThroughBlock([])).toBeNull();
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
