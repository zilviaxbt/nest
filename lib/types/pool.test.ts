import { describe, it, expect } from "vitest";
import { poolSchema, poolListSchema } from "./pool";

describe("poolSchema", () => {
  it("parses valid pool", () => {
    const raw = {
      pool_name: "GALA$Unit$none$none/GUSDC$Unit$none$none/3000",
      token0: "GALA",
      token1: "GUSDC",
      fee: 3000,
      liquidity: "1000000",
      token0_amount: "50000",
      token1_amount: "100000",
    };
    const r = poolSchema.safeParse(raw);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.pool_name).toBe(raw.pool_name);
      expect(r.data.token0).toBe("GALA");
      expect(r.data.fee).toBe(3000);
    }
  });

  it("rejects missing required fields", () => {
    expect(poolSchema.safeParse({}).success).toBe(false);
    expect(poolSchema.safeParse({ pool_name: "x", token0: "A" }).success).toBe(false);
  });
});

describe("poolListSchema", () => {
  it("parses array of pools", () => {
    const arr = [
      { pool_name: "p1", token0: "A", token1: "B", fee: 10000 },
    ];
    const r = poolListSchema.safeParse(arr);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toHaveLength(1);
  });
});
