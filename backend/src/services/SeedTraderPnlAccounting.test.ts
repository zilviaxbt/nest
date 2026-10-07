import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const script = readFileSync(resolve(__dirname, "../../scripts/seed-trader-pnl.mjs"), "utf8");
const body = script.slice(script.indexOf("function apply(row)"), script.indexOf("/** Walk chronologically"));

describe("seed trader PnL accounting without executing the database script", () => {
  it("retires unpriced sells without marking the row stale and cannot reuse basis", () => {
    const acc = new Map<string, Record<string, number | boolean>>();
    const context = { acc, poolToken: new Map([["pool", "token"]]), dirty: null, unmappedPools: 0 };
    const apply = runInNewContext(`${body}; apply`, context) as (row: object) => void;
    const trade = (side: string, usd: number | null, price: number | null, block: number) =>
      apply({ trader: "wallet", pair: "pool", side, amount_usd: usd, price_usd: price, block, ts: block });
    trade("buy", 100, 10, 1);
    trade("sell", null, null, 2);
    trade("sell", 1000, 100, 3);
    expect(acc.get("wallet|token")).toMatchObject({ positionQty: 0, realizedPnl: 0, pricedTradeCount: 2 });
    // Seeded rows are written stale = false; the accumulator carries no flag.
    expect(acc.get("wallet|token")).not.toHaveProperty("stale");
  });
});
