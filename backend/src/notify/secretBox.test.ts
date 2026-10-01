import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  SECRET_BOX_HKDF_INFO_OPS,
  SECRET_BOX_IV_BYTES,
  SECRET_BOX_PREFIX,
  SECRET_BOX_TAG_BYTES,
  SecretBox,
  SecretBoxError,
  decodeSecretBoxKey,
  deriveSecretBoxKey,
  resolveSecretBox,
  secretBoxKeyId,
} from "./secretBox";

const KEY_A = randomBytes(32);
const KEY_B = randomBytes(32);
const AAD = { scope: "ops:notify:config", field: "discord.webhookUrl" };
const SECRET = "https://discord.com/api/webhooks/123456789012345678/" + "t".repeat(68);

function flipByte(sealed: string, index: number): string {
  const raw = Buffer.from(sealed.slice(SECRET_BOX_PREFIX.length), "base64");
  raw[index] = raw[index] ^ 0x01;
  return `${SECRET_BOX_PREFIX}${raw.toString("base64")}`;
}

describe("SecretBox seal / unseal", () => {
  const box = new SecretBox(KEY_A);

  it("round-trips a secret under its scope and field", () => {
    const sealed = box.seal(SECRET, AAD);
    expect(sealed.startsWith(SECRET_BOX_PREFIX)).toBe(true);
    expect(sealed).not.toContain("webhooks");
    expect(SecretBox.isSealed(sealed)).toBe(true);
    expect(box.unseal(sealed, AAD)).toBe(SECRET);
    const detail = box.unsealDetailed(sealed, AAD);
    expect(detail).toEqual({ plaintext: SECRET, keyId: box.keyId, current: true });
  });

  it("round-trips the empty string and multi-byte text", () => {
    expect(box.unseal(box.seal("", AAD), AAD)).toBe("");
    const text = "chat —100 ünïcödé 🔔";
    expect(box.unseal(box.seal(text, AAD), AAD)).toBe(text);
  });

  it("binds the AAD: a value moved to another scope or field refuses to open", () => {
    const sealed = box.seal(SECRET, AAD);
    expect(() => box.unseal(sealed, { ...AAD, scope: "0xabc|DISCORD" })).toThrow(SecretBoxError);
    expect(() => box.unseal(sealed, { ...AAD, field: "telegram.botToken" })).toThrow(SecretBoxError);
    try {
      box.unseal(sealed, { ...AAD, field: "other" });
    } catch (err) {
      expect((err as SecretBoxError).code).toBe("unseal_failed");
    }
  });

  it("length-prefixes the AAD components: a `|` inside the scope cannot be re-split into the field", () => {
    // Regression: the bare `scope|field` join made these two byte-identical, so a
    // value sealed under the first pair opened under the second.
    const ownerScoped = { scope: "0xabc|DISCORD", field: "destination" };
    const fieldShifted = { scope: "0xabc", field: "DISCORD|destination" };
    const sealed = box.seal(SECRET, ownerScoped);
    expect(box.unseal(sealed, ownerScoped)).toBe(SECRET);
    expect(() => box.unseal(sealed, fieldShifted)).toThrow(SecretBoxError);
    expect(() => box.unseal(box.seal(SECRET, fieldShifted), ownerScoped)).toThrow(SecretBoxError);
    // Multi-byte components round-trip (lengths are UTF-8 byte counts).
    const unicode = { scope: "ünï|DISCORD", field: "déstination" };
    expect(box.unseal(box.seal(SECRET, unicode), unicode)).toBe(SECRET);
    expect(() => box.unseal(box.seal(SECRET, unicode), { scope: "ünï", field: "DISCORD|déstination" })).toThrow(SecretBoxError);
  });

  it("rejects an empty scope or field rather than sealing under a shared AAD", () => {
    expect(() => box.seal(SECRET, { scope: "", field: "x" })).toThrow(SecretBoxError);
    expect(() => box.seal(SECRET, { scope: "x", field: "" })).toThrow(SecretBoxError);
  });

  it("throws on any tampered byte — iv, tag or ciphertext", () => {
    const sealed = box.seal(SECRET, AAD);
    const ctStart = SECRET_BOX_IV_BYTES + SECRET_BOX_TAG_BYTES;
    expect(() => box.unseal(flipByte(sealed, 0), AAD)).toThrow(SecretBoxError); // iv
    expect(() => box.unseal(flipByte(sealed, SECRET_BOX_IV_BYTES + 3), AAD)).toThrow(SecretBoxError); // tag
    expect(() => box.unseal(flipByte(sealed, ctStart + 5), AAD)).toThrow(SecretBoxError); // ciphertext
  });

  it("names the failure when the value is not sealed or is truncated", () => {
    expect(() => box.unseal("plaintext-url", AAD)).toThrow(/enc:v1:/);
    try {
      box.unseal("plaintext-url", AAD);
    } catch (err) {
      expect((err as SecretBoxError).code).toBe("not_sealed");
    }
    try {
      box.unseal(`${SECRET_BOX_PREFIX}${Buffer.alloc(10).toString("base64")}`, AAD);
    } catch (err) {
      expect((err as SecretBoxError).code).toBe("malformed");
    }
    expect(SecretBox.isSealed(undefined)).toBe(false);
    expect(SecretBox.isSealed("")).toBe(false);
  });

  it("uses a fresh IV per seal: identical input never yields identical output", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const sealed = box.seal(SECRET, AAD);
      expect(seen.has(sealed)).toBe(false);
      seen.add(sealed);
      expect(box.unseal(sealed, AAD)).toBe(SECRET);
    }
    const [a, b] = [...seen];
    const ivA = Buffer.from(a.slice(SECRET_BOX_PREFIX.length), "base64").subarray(0, SECRET_BOX_IV_BYTES);
    const ivB = Buffer.from(b.slice(SECRET_BOX_PREFIX.length), "base64").subarray(0, SECRET_BOX_IV_BYTES);
    expect(ivA.equals(ivB)).toBe(false);
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => new SecretBox(randomBytes(16))).toThrow(SecretBoxError);
  });
});

describe("SecretBox key rotation", () => {
  it("opens a value sealed under the PREV key and says so; a box without PREV cannot", () => {
    const old = new SecretBox(KEY_A);
    const sealed = old.seal(SECRET, AAD);

    const rotated = new SecretBox(KEY_B, [KEY_A]);
    const detail = rotated.unsealDetailed(sealed, AAD);
    expect(detail.plaintext).toBe(SECRET);
    expect(detail.current).toBe(false);
    expect(detail.keyId).toBe(old.keyId);
    expect(rotated.prevKeyIds).toEqual([old.keyId]);

    // Re-sealing under the rotated box yields a value only the new key opens.
    const resealed = rotated.seal(detail.plaintext, AAD);
    expect(rotated.unsealDetailed(resealed, AAD).current).toBe(true);
    expect(() => old.unseal(resealed, AAD)).toThrow(SecretBoxError);

    const fresh = new SecretBox(KEY_B);
    expect(() => fresh.unseal(sealed, AAD)).toThrow(SecretBoxError);
  });

  it("drops a PREV equal to the current key", () => {
    const box = new SecretBox(KEY_A, [KEY_A]);
    expect(box.prevKeyIds).toEqual([]);
  });
});

describe("keyId", () => {
  it("is stable for the same key, 8 hex chars, and differs between keys", () => {
    const a1 = new SecretBox(KEY_A).keyId;
    const a2 = new SecretBox(Buffer.from(KEY_A)).keyId;
    expect(a1).toBe(a2);
    expect(a1).toMatch(/^[0-9a-f]{8}$/);
    expect(a1).toBe(secretBoxKeyId(KEY_A));
    expect(new SecretBox(KEY_B).keyId).not.toBe(a1);
  });

  it("is a fingerprint, not key material", () => {
    const id = secretBoxKeyId(KEY_A);
    expect(KEY_A.toString("hex")).not.toContain(id.repeat(2));
    expect(KEY_A.toString("base64")).not.toContain(id);
  });
});

describe("decodeSecretBoxKey", () => {
  it("accepts exactly 32 base64 bytes and nothing else", () => {
    expect(decodeSecretBoxKey(KEY_A.toString("base64"))?.equals(KEY_A)).toBe(true);
    expect(decodeSecretBoxKey(`  ${KEY_A.toString("base64")}  `)?.equals(KEY_A)).toBe(true);
    expect(decodeSecretBoxKey(KEY_A.toString("base64url"))?.equals(KEY_A)).toBe(true);
    expect(decodeSecretBoxKey(randomBytes(31).toString("base64"))).toBeNull();
    expect(decodeSecretBoxKey(randomBytes(33).toString("base64"))).toBeNull();
    expect(decodeSecretBoxKey("not base64!!")).toBeNull();
    expect(decodeSecretBoxKey("")).toBeNull();
    expect(decodeSecretBoxKey(undefined)).toBeNull();
  });
});

describe("deriveSecretBoxKey / resolveSecretBox", () => {
  it("HKDF is deterministic per secret and separated by info", () => {
    const k1 = deriveSecretBoxKey("ingest-token-value", SECRET_BOX_HKDF_INFO_OPS);
    const k2 = deriveSecretBoxKey("ingest-token-value", SECRET_BOX_HKDF_INFO_OPS);
    const k3 = deriveSecretBoxKey("ingest-token-value", "nest-other-store-v1");
    const k4 = deriveSecretBoxKey("another-token", SECRET_BOX_HKDF_INFO_OPS);
    expect(k1.length).toBe(32);
    expect(k1.equals(k2)).toBe(true);
    expect(k1.equals(k3)).toBe(false);
    expect(k1.equals(k4)).toBe(false);
  });

  it("prefers the dedicated key over the fallback secret", () => {
    const dedicated = resolveSecretBox({
      key: KEY_A.toString("base64"),
      fallbackSecret: "ingest-token-value",
      hkdfInfo: SECRET_BOX_HKDF_INFO_OPS,
    });
    expect(dedicated.box?.keyId).toBe(secretBoxKeyId(KEY_A));
    expect(dedicated.box && dedicated.keySource).toBe("env");

    const derived = resolveSecretBox({ fallbackSecret: "ingest-token-value", hkdfInfo: SECRET_BOX_HKDF_INFO_OPS });
    expect(derived.box && derived.keySource).toBe("derived");
    expect(derived.box?.keyId).toBe(secretBoxKeyId(deriveSecretBoxKey("ingest-token-value", SECRET_BOX_HKDF_INFO_OPS)));
    expect(derived.box?.keyId).not.toBe(dedicated.box?.keyId);
  });

  it("yields no box, with a reason naming no value, when there is no key material or it is malformed", () => {
    const none = resolveSecretBox({});
    expect(none.box).toBeNull();
    expect(!none.box && none.reason).toMatch(/no key material/);

    const bad = resolveSecretBox({ key: "short", fallbackSecret: "ingest-token-value", hkdfInfo: SECRET_BOX_HKDF_INFO_OPS });
    expect(bad.box).toBeNull();
    expect(!bad.box && bad.reason).toMatch(/32 bytes/);
    expect(JSON.stringify(bad)).not.toContain("ingest-token-value");

    const noInfo = resolveSecretBox({ fallbackSecret: "ingest-token-value" });
    expect(noInfo.box).toBeNull();
  });

  it("carries PREV for unseal and warns (without failing) when PREV is malformed", () => {
    const sealedUnderA = new SecretBox(KEY_A).seal(SECRET, AAD);
    const rotated = resolveSecretBox({ key: KEY_B.toString("base64"), prevKey: KEY_A.toString("base64") });
    expect(rotated.box?.unseal(sealedUnderA, AAD)).toBe(SECRET);
    expect(rotated.warnings).toEqual([]);

    const badPrev = resolveSecretBox({ key: KEY_B.toString("base64"), prevKey: "nope" });
    expect(badPrev.box).not.toBeNull();
    expect(badPrev.warnings).toHaveLength(1);
    expect(badPrev.warnings[0]).toMatch(/previous key/);
  });
});
