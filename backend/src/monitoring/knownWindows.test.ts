import { describe, expect, it } from "vitest";

import {
  KNOWN_WINDOWS,
  activeWindows,
  annotateWithWindows,
  isWindowActive,
  knownWindowsAt,
  type KnownWindowDef,
} from "./knownWindows";

const at = (iso: string) => Date.parse(iso);

describe("known windows", () => {
  it("declares the host-snapshot and pg-dump windows", () => {
    expect(KNOWN_WINDOWS.map((w) => [w.id, w.fromUtc, w.toUtc])).toEqual([
      ["host-snapshot", "07:00", "07:50"],
      ["pg-dump", "00:30", "05:45"],
    ]);
  });

  it("is inclusive at the start and exclusive at the end", () => {
    const [snapshot] = KNOWN_WINDOWS;
    expect(isWindowActive(snapshot, at("2026-09-30T06:59:59Z"))).toBe(false);
    expect(isWindowActive(snapshot, at("2026-09-30T07:00:00Z"))).toBe(true);
    expect(isWindowActive(snapshot, at("2026-09-30T07:30:00Z"))).toBe(true);
    expect(isWindowActive(snapshot, at("2026-09-30T07:49:59Z"))).toBe(true);
    expect(isWindowActive(snapshot, at("2026-09-30T07:50:00Z"))).toBe(false);
  });

  it("returns only the window that is open", () => {
    expect(activeWindows(at("2026-09-30T07:30:00Z")).map((w) => w.id)).toEqual(["host-snapshot"]);
    expect(activeWindows(at("2026-10-01T03:00:00Z")).map((w) => w.id)).toEqual(["pg-dump"]);
    expect(activeWindows(at("2026-09-30T23:18:00Z"))).toEqual([]);
  });

  it("reports every window with its flag (the chain.windows[] shape)", () => {
    expect(knownWindowsAt(at("2026-10-01T00:30:00Z"))).toEqual([
      { ...KNOWN_WINDOWS[0], active: false },
      { ...KNOWN_WINDOWS[1], active: true },
    ]);
  });

  it("handles a window that wraps past midnight", () => {
    const wrap: KnownWindowDef = { id: "wrap", fromUtc: "23:30", toUtc: "00:15", note: "n" };
    expect(isWindowActive(wrap, at("2026-09-30T23:29:00Z"))).toBe(false);
    expect(isWindowActive(wrap, at("2026-09-30T23:45:00Z"))).toBe(true);
    expect(isWindowActive(wrap, at("2026-10-01T00:10:00Z"))).toBe(true);
    expect(isWindowActive(wrap, at("2026-10-01T00:15:00Z"))).toBe(false);
  });

  it("treats an empty window as never active and rejects a malformed one", () => {
    expect(isWindowActive({ id: "e", fromUtc: "01:00", toUtc: "01:00", note: "" }, at("2026-09-30T01:00:00Z"))).toBe(
      false,
    );
    expect(() => isWindowActive({ id: "bad", fromUtc: "7:00", toUtc: "07:50", note: "" }, 0)).toThrow(/HH:MM/);
    expect(() => isWindowActive({ id: "bad", fromUtc: "07:00", toUtc: "24:00", note: "" }, 0)).toThrow(/HH:MM/);
  });

  it("annotates without changing the message when no window is open", () => {
    const msg = "DEX ingestion stopped — 0 blocks/min for 4m";
    expect(annotateWithWindows(msg, activeWindows(at("2026-09-30T12:00:00Z")))).toBe(msg);
    expect(annotateWithWindows(msg, activeWindows(at("2026-09-30T07:30:00Z")))).toBe(
      msg +
        " [inside the host-snapshot window 07:00–07:50Z — HostDudes host-side VM snapshot; guest disk writes" +
        " freeze; flushes take 5–12 min; not an outage]",
    );
  });

  it("ignores inactive entries handed to the annotator", () => {
    const all = knownWindowsAt(at("2026-09-30T12:00:00Z"));
    expect(annotateWithWindows("m", all)).toBe("m");
  });
});
