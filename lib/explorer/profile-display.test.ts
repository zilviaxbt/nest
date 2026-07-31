import { describe, expect, it } from "vitest";
import { addressPageTitle, profileMonogram } from "./profile-display";

const ADDR = "0x1234567890abcdef1234567890abcdef12345678";

describe("addressPageTitle", () => {
  it("renders 'DisplayName (0x1234…abcd)' for claimed profiles", () => {
    expect(addressPageTitle("nest.eth", ADDR)).toBe("nest.eth (0x1234…5678)");
  });

  it("falls back to the kind + short address when unclaimed", () => {
    expect(addressPageTitle(null, ADDR)).toBe(`Address ${"0x1234…5678"}`);
    expect(addressPageTitle(undefined, ADDR, "Contract")).toBe("Contract 0x1234…5678");
  });

  it("treats whitespace-only names as unclaimed", () => {
    expect(addressPageTitle("   ", ADDR)).toBe("Address 0x1234…5678");
  });
});

describe("profileMonogram", () => {
  it("takes initials of the first two words", () => {
    expect(profileMonogram("Jesse Riggi")).toBe("JR");
    expect(profileMonogram("mad max returns")).toBe("MM");
  });

  it("uses a single initial for one-word names", () => {
    expect(profileMonogram("satoshi")).toBe("S");
  });

  it("falls back to ? when empty", () => {
    expect(profileMonogram("")).toBe("?");
    expect(profileMonogram("   ")).toBe("?");
    expect(profileMonogram(null)).toBe("?");
  });
});
