import { describe, expect, it } from "vitest";

import { allNftVenues, isSettlementContract, venueBySlug } from "./venueRegistry";

describe("NFT venue registry", () => {
  it("gives every attributable venue a lowercase settlement contract: the only emitters its fills count from", () => {
    // settlementContracts doubles as the venue pass's emitter allowlist, which
    // compares against the lowercased log address. A venue that gains fill
    // topics or a decoder without one would have every fill dropped silently.
    const attributable = allNftVenues().filter((v) => v.fillTopics.length > 0 || v.decoder !== null);
    expect(attributable.map((v) => v.slug)).toContain("seaport");
    for (const venue of attributable) {
      expect(venue.settlementContracts.length, venue.slug).toBeGreaterThan(0);
      for (const contract of venue.settlementContracts) {
        expect(contract, venue.slug).toMatch(/^0x[0-9a-f]{40}$/);
      }
    }
  });

  it("registers Seaport 1.6 alone as the Seaport emitter", () => {
    // 2026-10-07: 153,914 of the retained week's 153,915 OrderFulfilled logs
    // came from 1.6; the lone 1.5 fill is deliberately left unregistered.
    expect(venueBySlug("seaport")?.settlementContracts).toEqual([
      "0x0000000000000068f116a894984e2db1123eb395",
    ]);
    expect(isSettlementContract("0x00000000000000adc04c56bf30ac9d3c0aaf14dc")).toBe(false);
  });
});
