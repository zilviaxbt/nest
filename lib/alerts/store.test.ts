import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALERTS_CAP,
  ALERTS_STORAGE_KEY,
  ALERT_VERSION,
  buildAlert,
  isAlertRecord,
  parseAlerts,
  patchAlert,
  withAlert,
  withFiredSeen,
  withoutAlert,
  withoutFired,
  type AlertRecord,
} from "./store";

function makeAlert(overrides: Partial<AlertRecord> = {}): AlertRecord {
  return {
    v: ALERT_VERSION,
    id: "a-1",
    kind: "price-cross",
    poolName: "HENS/WETH/3000",
    baseSymbol: "HENS",
    quoteSymbol: "WETH",
    threshold: 0.0042,
    direction: "above",
    baselineValue: 0.004,
    createdAt: 1_754_000_000_000,
    muted: false,
    ...overrides,
  };
}

describe("isAlertRecord", () => {
  it("accepts well-formed records of every kind", () => {
    expect(isAlertRecord(makeAlert())).toBe(true);
    expect(
      isAlertRecord(
        makeAlert({ kind: "pct-move", direction: undefined, baselineValue: undefined, threshold: 10 })
      )
    ).toBe(true);
    expect(
      isAlertRecord(
        makeAlert({ kind: "volume-spike", direction: undefined, threshold: 50_000 })
      )
    ).toBe(true);
  });

  it("accepts fired + seen stamps", () => {
    expect(isAlertRecord(makeAlert({ firedAt: 1, firedValue: 0.005, seen: false }))).toBe(true);
    expect(isAlertRecord(makeAlert({ firedAt: 1, seen: true }))).toBe(true);
  });

  it("rejects wrong versions, kinds, and shapes", () => {
    expect(isAlertRecord(null)).toBe(false);
    expect(isAlertRecord("alert")).toBe(false);
    expect(isAlertRecord(makeAlert({ v: 2 as never }))).toBe(false);
    expect(isAlertRecord(makeAlert({ kind: "wallet-activity" as never }))).toBe(false);
    expect(isAlertRecord(makeAlert({ id: "" }))).toBe(false);
    expect(isAlertRecord(makeAlert({ poolName: "" }))).toBe(false);
    expect(isAlertRecord(makeAlert({ createdAt: Number.NaN }))).toBe(false);
    expect(isAlertRecord(makeAlert({ muted: "yes" as never }))).toBe(false);
    expect(isAlertRecord(makeAlert({ firedAt: Number.NaN }))).toBe(false);
    expect(isAlertRecord(makeAlert({ seen: 1 as never }))).toBe(false);
  });

  it("rejects non-positive or non-finite thresholds", () => {
    expect(isAlertRecord(makeAlert({ threshold: 0 }))).toBe(false);
    expect(isAlertRecord(makeAlert({ threshold: -5 }))).toBe(false);
    expect(isAlertRecord(makeAlert({ threshold: Number.POSITIVE_INFINITY }))).toBe(false);
    expect(isAlertRecord(makeAlert({ threshold: "10" as never }))).toBe(false);
  });

  it("requires direction exactly for price-cross", () => {
    expect(isAlertRecord(makeAlert({ direction: undefined }))).toBe(false);
    expect(isAlertRecord(makeAlert({ direction: "sideways" as never }))).toBe(false);
    // …and forbids it elsewhere.
    expect(
      isAlertRecord(makeAlert({ kind: "pct-move", threshold: 10, direction: "above" }))
    ).toBe(false);
  });
});

describe("parseAlerts", () => {
  it("returns [] for null, garbage, and non-arrays", () => {
    expect(parseAlerts(null)).toEqual([]);
    expect(parseAlerts(undefined)).toEqual([]);
    expect(parseAlerts("")).toEqual([]);
    expect(parseAlerts("{not json")).toEqual([]);
    expect(parseAlerts(JSON.stringify({ alerts: [] }))).toEqual([]);
  });

  it("drops malformed entries and keeps valid ones", () => {
    const good = makeAlert();
    const raw = JSON.stringify([good, { junk: true }, 42, null]);
    expect(parseAlerts(raw)).toEqual([good]);
  });

  it("re-asserts newest-first order and the cap on external edits", () => {
    const older = makeAlert({ id: "a", createdAt: 1000 });
    const newer = makeAlert({ id: "b", createdAt: 2000 });
    expect(parseAlerts(JSON.stringify([older, newer]))).toEqual([newer, older]);

    const many = Array.from({ length: ALERTS_CAP + 20 }, (_, i) =>
      makeAlert({ id: `a-${i}`, createdAt: i })
    );
    const parsed = parseAlerts(JSON.stringify(many));
    expect(parsed).toHaveLength(ALERTS_CAP);
    expect(parsed[0]!.id).toBe(`a-${ALERTS_CAP + 19}`);
  });
});

describe("withAlert / withoutAlert / patchAlert", () => {
  it("prepends newest first and caps", () => {
    const full = Array.from({ length: ALERTS_CAP }, (_, i) => makeAlert({ id: `a-${i}` }));
    const next = withAlert(full, makeAlert({ id: "newest" }));
    expect(next).toHaveLength(ALERTS_CAP);
    expect(next[0]!.id).toBe("newest");
    expect(next.some((a) => a.id === `a-${ALERTS_CAP - 1}`)).toBe(false);
  });

  it("withoutAlert removes by id and is reference-stable when absent", () => {
    const list = [makeAlert({ id: "a" }), makeAlert({ id: "b" })];
    expect(withoutAlert(list, "a").map((a) => a.id)).toEqual(["b"]);
    expect(withoutAlert(list, "zzz")).toBe(list);
  });

  it("patchAlert patches in place and is reference-stable when absent", () => {
    const list = [makeAlert({ id: "a" }), makeAlert({ id: "b" })];
    const next = patchAlert(list, "b", { muted: true });
    expect(next[1]!.muted).toBe(true);
    expect(next[0]).toBe(list[0]);
    expect(patchAlert(list, "zzz", { muted: true })).toBe(list);
  });
});

describe("withFiredSeen / withoutFired", () => {
  const active = makeAlert({ id: "active" });
  const unseen = makeAlert({ id: "unseen", firedAt: 5, firedValue: 1, seen: false });
  const seen = makeAlert({ id: "seen", firedAt: 6, firedValue: 1, seen: true });

  it("marks only fired-and-unseen records seen", () => {
    const next = withFiredSeen([active, unseen, seen]);
    expect(next.find((a) => a.id === "unseen")!.seen).toBe(true);
    expect(next.find((a) => a.id === "active")!.seen).toBeUndefined();
    // Untouched records keep their identity; a no-op list keeps ITS identity.
    expect(next.find((a) => a.id === "seen")).toBe(seen);
    const noop = [active, seen];
    expect(withFiredSeen(noop)).toBe(noop);
  });

  it("withoutFired drops fired records only", () => {
    expect(withoutFired([active, unseen, seen]).map((a) => a.id)).toEqual(["active"]);
    const noop = [active];
    expect(withoutFired(noop)).toBe(noop);
  });
});

describe("buildAlert", () => {
  it("builds a valid price-cross record with direction + baseline", () => {
    const a = buildAlert(
      {
        kind: "price-cross",
        poolName: "HENS/WETH/3000",
        baseSymbol: "HENS",
        quoteSymbol: "WETH",
        threshold: 0.005,
        direction: "below",
        baselineValue: 0.0061,
      },
      1_754_000_000_000
    );
    expect(isAlertRecord(a)).toBe(true);
    expect(a.direction).toBe("below");
    expect(a.baselineValue).toBe(0.0061);
    expect(a.createdAt).toBe(1_754_000_000_000);
    expect(a.muted).toBe(false);
    expect(a.firedAt).toBeUndefined();
  });

  it("never attaches direction/baseline to level kinds", () => {
    const a = buildAlert({
      kind: "volume-spike",
      poolName: "p",
      baseSymbol: "A",
      quoteSymbol: "B",
      threshold: 1000,
      // Hostile input: a direction that must be discarded for this kind.
      direction: "above",
      baselineValue: 5,
    });
    expect(a.direction).toBeUndefined();
    expect(a.baselineValue).toBeUndefined();
    expect(isAlertRecord(a)).toBe(true);
  });

  it("generates unique ids", () => {
    const ids = new Set(
      Array.from({ length: 50 }, () =>
        buildAlert({
          kind: "pct-move",
          poolName: "p",
          baseSymbol: "A",
          quoteSymbol: "B",
          threshold: 10,
        }).id
      )
    );
    expect(ids.size).toBe(50);
  });
});

describe("storage shell", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** Minimal localStorage + window stub for the node test environment. */
  function stubWindow() {
    const store = new Map<string, string>();
    const localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    vi.stubGlobal("window", {
      localStorage,
      addEventListener: () => undefined,
    });
    return store;
  }

  it("round-trips create → mute → fire → seen → clear and notifies", async () => {
    const store = stubWindow();
    vi.resetModules();
    const alerts = await import("./store");

    expect(alerts.getAlertsSnapshot()).toEqual([]);

    let ticks = 0;
    const unsubscribe = alerts.subscribeAlerts(() => {
      ticks += 1;
    });

    const a = alerts.addAlert({
      kind: "pct-move",
      poolName: "HENS/WETH/3000",
      baseSymbol: "HENS",
      quoteSymbol: "WETH",
      threshold: 25,
    })!;
    expect(a).not.toBeNull();
    expect(ticks).toBe(1);

    alerts.setAlertMuted(a.id, true);
    expect(alerts.getAlertsSnapshot()[0]!.muted).toBe(true);
    expect(ticks).toBe(2);

    alerts.markAlertFired(a.id, 31.2, 7_000);
    const fired = alerts.getAlertsSnapshot()[0]!;
    expect(fired.firedAt).toBe(7_000);
    expect(fired.firedValue).toBe(31.2);
    expect(fired.seen).toBe(false);
    expect(alerts.getUnseenFiredCount()).toBe(1);

    // Idempotent: a second fire is a silent no-op (no write, no notify).
    const ticksBefore = ticks;
    alerts.markAlertFired(a.id, 99, 8_000);
    expect(alerts.getAlertsSnapshot()[0]!.firedAt).toBe(7_000);
    expect(ticks).toBe(ticksBefore);

    alerts.markFiredAlertsSeen();
    expect(alerts.getUnseenFiredCount()).toBe(0);

    // Stable reference between writes (useSyncExternalStore contract).
    const snapshot = alerts.getAlertsSnapshot();
    expect(alerts.getAlertsSnapshot()).toBe(snapshot);
    // Persisted under the versioned key.
    expect(alerts.parseAlerts(store.get(ALERTS_STORAGE_KEY)!)).toHaveLength(1);

    alerts.clearFiredAlerts();
    expect(alerts.getAlertsSnapshot()).toEqual([]);
    unsubscribe();
  });

  it("deleteAlert removes an active record", async () => {
    stubWindow();
    vi.resetModules();
    const alerts = await import("./store");
    const a = alerts.addAlert({
      kind: "volume-spike",
      poolName: "p",
      baseSymbol: "A",
      quoteSymbol: "B",
      threshold: 1000,
    })!;
    alerts.deleteAlert(a.id);
    expect(alerts.getAlertsSnapshot()).toEqual([]);
  });

  it("is a silent no-op without a window (server)", async () => {
    vi.resetModules();
    const alerts = await import("./store");
    expect(
      alerts.addAlert({
        kind: "pct-move",
        poolName: "p",
        baseSymbol: "A",
        quoteSymbol: "B",
        threshold: 10,
      })
    ).toBeNull();
    expect(alerts.getAlertsSnapshot()).toEqual([]);
    expect(alerts.getServerAlertsSnapshot()).toEqual([]);
    expect(alerts.getUnseenFiredCount()).toBe(0);
  });
});
