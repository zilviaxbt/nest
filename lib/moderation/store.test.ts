import { afterEach, describe, expect, it } from "vitest";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import {
  assertCanSpeakInChat,
  assertNotBanned,
  banAddress,
  clearRestriction,
  isBanned,
  muteAddress,
} from "@/lib/moderation/store";

const DATA_FILE = join(process.cwd(), "data", "moderation.json");

afterEach(() => {
  if (existsSync(DATA_FILE)) unlinkSync(DATA_FILE);
});

describe("moderation store", () => {
  const target = "0x00000000000000000000000000000000000000aa";
  const mod = "0x00000000000000000000000000000000000000bb";

  it("mutes posting only", async () => {
    await muteAddress({ targetAddress: target, createdBy: mod });
    expect(isBanned(target)).toBe(false);
    expect(() => assertNotBanned(target)).not.toThrow();
    expect(() => assertCanSpeakInChat(target)).toThrow(/muted/i);
  });

  it("bans platform-wide", async () => {
    await banAddress({ targetAddress: target, createdBy: mod, reason: "abuse" });
    expect(isBanned(target)).toBe(true);
    expect(() => assertNotBanned(target)).toThrow(/banned/i);
    expect(() => assertCanSpeakInChat(target)).toThrow(/banned/i);
    await clearRestriction(target);
    expect(isBanned(target)).toBe(false);
  });
});
