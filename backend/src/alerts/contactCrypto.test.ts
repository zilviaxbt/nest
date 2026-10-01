import { createHash, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { SECRET_BOX_PREFIX } from "../notify/secretBox";
import {
  ContactCrypto,
  ContactCryptoError,
  contactDestinationHash,
  isSealedContactChannel,
  resolveContactCrypto,
} from "./contactCrypto";

const KEY_A = randomBytes(32).toString("base64");
const KEY_B = randomBytes(32).toString("base64");
const OWNER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER_OWNER = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrStUvWxYz0123";
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;
const CHAT_ID = "987654321";

function cryptoWith(key?: string, prevKey?: string): ContactCrypto {
  return resolveContactCrypto({ key, prevKey }).crypto;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof ContactCryptoError) return err.code;
    throw err;
  }
  return undefined;
}

describe("contactCrypto — DISCORD (sealed)", () => {
  const crypto = cryptoWith(KEY_A);

  it("seals the webhook URL and opens it again for the same owner", () => {
    const encoded = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    expect(encoded.destination.startsWith(SECRET_BOX_PREFIX)).toBe(true);
    expect(encoded.destination).not.toContain(TOKEN);
    expect(encoded.destination).not.toContain("webhooks");
    expect(crypto.decodeDestination(OWNER, "DISCORD", encoded.destination)).toEqual({
      plaintext: WEBHOOK,
      current: true,
    });
  });

  it("binds the seal to the owner: another wallet's row cannot open it", () => {
    const { destination } = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    expect(codeOf(() => crypto.decodeDestination(OTHER_OWNER, "DISCORD", destination))).toBe("unseal_failed");
  });

  it("scopes by the checksummed wallet, so any casing of the same wallet opens it", () => {
    const { destination } = crypto.encodeDestination(OWNER.toLowerCase(), "DISCORD", WEBHOOK);
    expect(crypto.decodeDestination(OWNER, "DISCORD", destination).plaintext).toBe(WEBHOOK);
  });

  it("seals differently every time but hashes the same — the hash is the lookup key", () => {
    const a = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    const b = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    expect(a.destination).not.toBe(b.destination);
    expect(a.destinationHash).toBe(b.destinationHash);
    expect(a.destinationHash).toBe(createHash("sha256").update(WEBHOOK).digest("hex"));
  });

  it("refuses to open under another key, and opens under PREV with current=false", () => {
    const { destination } = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    expect(codeOf(() => cryptoWith(KEY_B).decodeDestination(OWNER, "DISCORD", destination))).toBe("unseal_failed");
    expect(cryptoWith(KEY_B, KEY_A).decodeDestination(OWNER, "DISCORD", destination)).toEqual({
      plaintext: WEBHOOK,
      current: false,
    });
  });

  it("refuses a plaintext value where a seal belongs, and a double seal", () => {
    expect(codeOf(() => crypto.decodeDestination(OWNER, "DISCORD", WEBHOOK))).toBe("not_sealed");
    const { destination } = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    expect(codeOf(() => crypto.encodeDestination(OWNER, "DISCORD", destination))).toBe("unexpected_sealed");
  });

  it("refuses an owner that is not a wallet address", () => {
    expect(codeOf(() => crypto.encodeDestination("owner", "DISCORD", WEBHOOK))).toBe("bad_owner");
  });

  it("never puts the destination into an error message", () => {
    const { destination } = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    for (const fn of [
      () => crypto.decodeDestination(OTHER_OWNER, "DISCORD", destination),
      () => crypto.decodeDestination(OWNER, "DISCORD", WEBHOOK),
      () => cryptoWith(undefined).encodeDestination(OWNER, "DISCORD", WEBHOOK),
    ]) {
      try {
        fn();
        expect.unreachable();
      } catch (err) {
        expect(String((err as Error).message)).not.toContain(TOKEN);
        expect(String((err as Error).message)).not.toContain(destination.slice(SECRET_BOX_PREFIX.length, 30));
      }
    }
  });
});

describe("contactCrypto — TELEGRAM (plain identifier)", () => {
  it("stores the chat id as-is and needs no key", () => {
    const keyless = cryptoWith(undefined);
    expect(keyless.canSeal).toBe(false);
    const encoded = keyless.encodeDestination(OWNER, "TELEGRAM", CHAT_ID);
    expect(encoded).toEqual({ destination: CHAT_ID, destinationHash: contactDestinationHash(CHAT_ID) });
    expect(keyless.decodeDestination(OWNER, "TELEGRAM", CHAT_ID)).toEqual({ plaintext: CHAT_ID, current: true });
  });

  it("refuses a sealed value on the plain channel instead of sending ciphertext as a chat id", () => {
    const crypto = cryptoWith(KEY_A);
    const { destination } = crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK);
    expect(codeOf(() => crypto.decodeDestination(OWNER, "TELEGRAM", destination))).toBe("unexpected_sealed");
  });
});

describe("resolveContactCrypto", () => {
  it("seals only Discord", () => {
    expect(isSealedContactChannel("DISCORD")).toBe(true);
    expect(isSealedContactChannel("TELEGRAM")).toBe(false);
  });

  it("has no key without ALERTS_CONTACT_KEY — Discord refuses, Telegram works", () => {
    const resolved = resolveContactCrypto({});
    expect(resolved.crypto.canSeal).toBe(false);
    expect(resolved.crypto.keyId).toBeNull();
    expect(resolved.reason).toBeDefined();
    expect(codeOf(() => resolved.crypto.encodeDestination(OWNER, "DISCORD", WEBHOOK))).toBe("no_key");
  });

  it("treats a malformed key as no key, never as a derived one", () => {
    const resolved = resolveContactCrypto({ key: "not-a-key" });
    expect(resolved.crypto.canSeal).toBe(false);
    expect(resolved.reason).toMatch(/not 32 bytes/);
  });

  it("reports a malformed PREV key as a warning and keeps the current key", () => {
    const resolved = resolveContactCrypto({ key: KEY_A, prevKey: "short" });
    expect(resolved.crypto.canSeal).toBe(true);
    expect(resolved.crypto.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(resolved.warnings).toHaveLength(1);
    expect(resolved.warnings[0]).not.toContain("short");
  });
});
