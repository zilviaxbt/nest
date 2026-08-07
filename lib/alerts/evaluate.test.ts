import { describe, expect, it } from "vitest";
import type { Pool } from "@/lib/types";
import { ALERT_VERSION, type AlertRecord } from "./store";
import {
  alertValueText,
  describeAlertCondition,
  evaluateAlerts,
  metricsByPoolName,
  poolMetrics,
} from "./evaluate";

function makePool(overrides: Partial<Pool> & Record<string, unknown> = {}): Pool {
  return {
    pool_name: "HENS/WETH/3000",
    pool_hash: null,
    token0: "HENS",
    token1: "WETH",
    fee: 3000,
    volume_24h_usd: 120_000,
    price_usd: 0.004,
    price_change_24h: 4.2,
    ...overrides,
  } as Pool;
}

function makeAlert(overrides: Partial<AlertRecord> = {}): AlertRecord {
  return {
    v: ALERT_VERSION,
    id: "a-1",
    kind: "price-cross",
    poolName: "HENS/WETH/3000",
    baseSymbol: "HENS",
    quoteSymbol: "WETH",
    threshold: 0.005,
    direction: "above",
    baselineValue: 0.004,
    createdAt: 1,
    muted: false,
    ...overrides,
  };
}

describe("poolMetrics", () => {
  it("extracts finite metrics, tolerating the API's string-or-number values", () => {
    const m = poolMetrics(
      makePool({ price_usd: "0.0042", price_change_24h: "−nope", volume_24h_usd: 55 })
    );
    expect(m.price).toBeCloseTo(0.0042);
    expect(m.pct24h).toBeNull();
    expect(m.vol24h).toBe(55);
  });

  it("returns nulls for missing fields", () => {
    const m = poolMetrics(
      makePool({ price_usd: undefined, price_change_24h: null, volume_24h_usd: null })
    );
    expect(m).toEqual({ price: null, pct24h: null, vol24h: null });
  });

  it("indexes by pool_name", () => {
    const map = metricsByPoolName([makePool(), makePool({ pool_name: "B/WETH/500", price_usd: 2 })]);
    expect(map.get("B/WETH/500")!.price).toBe(2);
    expect(map.size).toBe(2);
  });
});

describe("evaluateAlerts — price-cross", () => {
  it("fires when the price crosses above the level", () => {
    const lastSeen = new Map<string, number>();
    const alert = makeAlert(); // threshold 0.005, baseline 0.004
    // Still below: arms, no fire.
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0045 })], lastSeen)).toEqual([]);
    // Crosses: fires with the observed value.
    const fires = evaluateAlerts([alert], [makePool({ price_usd: 0.0052 })], lastSeen);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.alert.id).toBe("a-1");
    expect(fires[0]!.value).toBeCloseTo(0.0052);
  });

  it("does NOT fire when created with price already past the level", () => {
    const lastSeen = new Map<string, number>();
    const alert = makeAlert({ baselineValue: 0.0060 }); // already above 0.005
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0061 })], lastSeen)).toEqual([]);
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0070 })], lastSeen)).toEqual([]);
    // Dips below, then re-crosses: NOW it fires.
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0049 })], lastSeen)).toEqual([]);
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0051 })], lastSeen)).toHaveLength(1);
  });

  it("fires below-direction crosses symmetrically", () => {
    const lastSeen = new Map<string, number>();
    const alert = makeAlert({ direction: "below", threshold: 0.003, baselineValue: 0.004 });
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0031 })], lastSeen)).toEqual([]);
    const fires = evaluateAlerts([alert], [makePool({ price_usd: 0.0029 })], lastSeen);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.value).toBeCloseTo(0.0029);
  });

  it("arms silently on first sight when no baseline was captured", () => {
    const lastSeen = new Map<string, number>();
    const alert = makeAlert({ baselineValue: undefined });
    // First payload arms (even though 0.006 ≥ 0.005) — a cross needs history.
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.006 })], lastSeen)).toEqual([]);
    expect(lastSeen.get("a-1")).toBeCloseTo(0.006);
    // No cross afterwards: stays quiet.
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.007 })], lastSeen)).toEqual([]);
  });

  it("skips on missing price without disturbing the detector", () => {
    const lastSeen = new Map<string, number>();
    const alert = makeAlert();
    expect(evaluateAlerts([alert], [makePool({ price_usd: null })], lastSeen)).toEqual([]);
    expect(lastSeen.has("a-1")).toBe(false);
    // Baseline still seeds the next real payload.
    expect(evaluateAlerts([alert], [makePool({ price_usd: 0.0052 })], lastSeen)).toHaveLength(1);
  });
});

describe("evaluateAlerts — level kinds", () => {
  it("pct-move fires on |Δ| in either direction", () => {
    const up = makeAlert({ id: "up", kind: "pct-move", direction: undefined, baselineValue: undefined, threshold: 10 });
    expect(evaluateAlerts([up], [makePool({ price_change_24h: 12.5 })], new Map())).toHaveLength(1);
    const down = evaluateAlerts([up], [makePool({ price_change_24h: -15 })], new Map());
    expect(down).toHaveLength(1);
    expect(down[0]!.value).toBe(-15);
    expect(evaluateAlerts([up], [makePool({ price_change_24h: 9.9 })], new Map())).toEqual([]);
    expect(evaluateAlerts([up], [makePool({ price_change_24h: null })], new Map())).toEqual([]);
  });

  it("volume-spike fires at/above the USD threshold", () => {
    const alert = makeAlert({ id: "v", kind: "volume-spike", direction: undefined, baselineValue: undefined, threshold: 100_000 });
    expect(evaluateAlerts([alert], [makePool({ volume_24h_usd: 100_000 })], new Map())).toHaveLength(1);
    expect(evaluateAlerts([alert], [makePool({ volume_24h_usd: 99_999 })], new Map())).toEqual([]);
    expect(evaluateAlerts([alert], [makePool({ volume_24h_usd: null })], new Map())).toEqual([]);
  });
});

describe("evaluateAlerts — skip rules", () => {
  it("skips muted, fired, and unknown-pool alerts", () => {
    const pools = [makePool({ price_change_24h: 50 })];
    const muted = makeAlert({ id: "m", kind: "pct-move", direction: undefined, baselineValue: undefined, threshold: 10, muted: true });
    const fired = makeAlert({ id: "f", kind: "pct-move", direction: undefined, baselineValue: undefined, threshold: 10, firedAt: 5 });
    const orphan = makeAlert({ id: "o", kind: "pct-move", direction: undefined, baselineValue: undefined, threshold: 10, poolName: "GONE/WETH/500" });
    expect(evaluateAlerts([muted, fired, orphan], pools, new Map())).toEqual([]);
  });

  it("evaluates independent alerts in one pass", () => {
    const pools = [
      makePool({ price_usd: 0.0052, price_change_24h: 30, volume_24h_usd: 500_000 }),
    ];
    const cross = makeAlert(); // baseline 0.004 < 0.005 ≤ 0.0052 → fires
    const move = makeAlert({ id: "m", kind: "pct-move", direction: undefined, baselineValue: undefined, threshold: 25 });
    const vol = makeAlert({ id: "v", kind: "volume-spike", direction: undefined, baselineValue: undefined, threshold: 250_000 });
    const fires = evaluateAlerts([cross, move, vol], pools, new Map());
    expect(fires.map((f) => f.alert.id).sort()).toEqual(["a-1", "m", "v"]);
  });
});

describe("display helpers", () => {
  it("describes conditions in each kind's unit", () => {
    expect(describeAlertCondition(makeAlert({ threshold: 0.005 }))).toBe("Price ≥ $0.005000");
    expect(describeAlertCondition(makeAlert({ direction: "below", threshold: 1.5 }))).toBe(
      "Price ≤ $1.50"
    );
    expect(
      describeAlertCondition(makeAlert({ kind: "pct-move", direction: undefined, threshold: 7.5 }))
    ).toBe("24h move ≥ 7.5%");
    expect(
      describeAlertCondition(makeAlert({ kind: "pct-move", direction: undefined, threshold: 25 }))
    ).toBe("24h move ≥ 25%");
    expect(
      describeAlertCondition(
        makeAlert({ kind: "volume-spike", direction: undefined, threshold: 1_240_000 })
      )
    ).toBe("24h volume ≥ $1.24M");
  });

  it("formats fired values in the alert's own unit", () => {
    expect(alertValueText(makeAlert(), 0.0052)).toBe("$0.005200");
    expect(
      alertValueText(makeAlert({ kind: "pct-move", direction: undefined }), -15)
    ).toBe("−15%");
    expect(
      alertValueText(makeAlert({ kind: "volume-spike", direction: undefined }), 500_000)
    ).toBe("$500.0K");
  });
});
