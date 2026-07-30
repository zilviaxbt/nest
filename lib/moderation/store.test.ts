import { afterAll, afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertCanSpeakInChat,
  assertNotBanned,
  banAddress,
  clearRestriction,
  isBanned,
  muteAddress,
} from "@/lib/moderation/store";

// The store resolves its path on first read/write, so redirecting it here — before
// any test body runs — keeps this suite off the live files under <cwd>/data.
const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), "nest-moderation-"));
process.env.NEST_DATA_DIR = TEST_DATA_DIR;

const DATA_FILE = join(TEST_DATA_DIR, "moderation.json");

afterEach(() => {
  if (existsSync(DATA_FILE)) unlinkSync(DATA_FILE);
});

afterAll(() => {
  rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe("moderation store", () => {
  const target = "0x00000000000000000000000000000000000000aa";
  const mod = "0x00000000000000000000000000000000000000bb";

  it("mutes posting only", async () => {
    await muteAddress({ targetAddress: target, createdBy: mod });
    expect(existsSync(DATA_FILE)).toBe(true);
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
