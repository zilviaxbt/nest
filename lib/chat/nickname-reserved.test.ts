import { describe, expect, it } from "vitest";

import {
  findReservedNicknameWord,
  nicknameMatchKey,
  nicknameUniqueKey,
  validateChatNickname,
} from "@/lib/chat/nickname-reserved";

describe("chat nickname reserved words", () => {
  it("blocks staff and impersonation substrings", () => {
    for (const name of [
      "Dev",
      "NestDev",
      "support",
      "TeamLead",
      "developer",
      "mod_helper",
      "OfficialNest",
      "admin123",
      "my_bot",
    ]) {
      expect(findReservedNicknameWord(name), name).toBeTruthy();
      expect(validateChatNickname(name).ok, name).toBe(false);
    }
  });

  it("keys ASCII nicknames exactly as before the look-alike folding", () => {
    expect(nicknameMatchKey("Nest_Dev-42!")).toBe("nestdev42");
    expect(nicknameMatchKey("Moon Walker")).toBe("moonwalker");
  });

  it("allows normal unique-style nicknames", () => {
    for (const name of ["moonwalker", "alpha_42", "ZilTrader", "rh_fan"]) {
      const result = validateChatNickname(name);
      expect(result.ok, name).toBe(true);
      if (result.ok) expect(result.nickname).toBe(name);
    }
  });

  it("rejects invalid shapes", () => {
    expect(validateChatNickname("ab").ok).toBe(false);
    expect(validateChatNickname("has space").ok).toBe(false);
    expect(validateChatNickname("bad-name").ok).toBe(false);
    expect(validateChatNickname("x".repeat(21)).ok).toBe(false);
  });

  it("normalizes uniqueness case-insensitively", () => {
    expect(nicknameUniqueKey("MoonWalker")).toBe("moonwalker");
    expect(nicknameUniqueKey(" moonwalker ")).toBe("moonwalker");
  });

  it("allows reserved nicknames only when bypassReserved is set", () => {
    expect(validateChatNickname("Dev").ok).toBe(false);
    const bypassed = validateChatNickname("Dev", { bypassReserved: true });
    expect(bypassed.ok).toBe(true);
    if (bypassed.ok) expect(bypassed.nickname).toBe("Dev");
  });
});
