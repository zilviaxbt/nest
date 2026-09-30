import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/**
 * At-rest sealing for the small secrets Nest must hold on behalf of a
 * destination: the ops Discord webhook URL / Telegram bot token stored in
 * explorer meta by the :9090 dashboard, and a user's Discord webhook URL in
 * `alert_contacts`. One primitive, two keys, two machines, no shared state.
 *
 * AES-256-GCM, 12-byte random IV, 16-byte tag, AAD = `<len>:<scope>|<len>:<field>`
 * (each component prefixed with its UTF-8 byte length, so the encoding stays
 * injective when a scope such as `<owner>|DISCORD` itself contains `|`) so a
 * sealed value copied from one row/field to another fails to open instead of
 * quietly resolving to somebody else's secret. Sealed format:
 *
 *     enc:v1:<base64( iv(12) || tag(16) || ciphertext )>
 *
 * Key material comes from the caller as a 32-byte base64 env value; when that
 * is absent a key is HKDF-SHA256-derived from a fallback secret (for the ops
 * store: MONITOR_INGEST_TOKEN with info "nest-ops-notify-v1"). `keyId` is the
 * first 8 hex of sha256(key) — enough to tell "sealed under a different key"
 * apart from "corrupted", and safe to serve on a status page. A previous key
 * may be supplied for unseal-only during rotation.
 *
 * No pgcrypto: nothing here touches SQL, so the key never appears in a
 * statement log.
 */

export const SECRET_BOX_PREFIX = "enc:v1:";
export const SECRET_BOX_KEY_BYTES = 32;
export const SECRET_BOX_IV_BYTES = 12;
export const SECRET_BOX_TAG_BYTES = 16;
/** HKDF `info` for the ops-notify store's derived key. Other stores pass their own. */
export const SECRET_BOX_HKDF_INFO_OPS = "nest-ops-notify-v1";

export type SecretBoxErrorCode = "not_sealed" | "malformed" | "unseal_failed" | "bad_aad";

export class SecretBoxError extends Error {
  constructor(
    public readonly code: SecretBoxErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SecretBoxError";
  }
}

/** Where a sealed value lives — bound into the ciphertext as AAD. */
export interface SecretBoxAad {
  /** Record/row identity, e.g. `ops:notify:config` or `<owner>|DISCORD`. */
  readonly scope: string;
  /** Which secret inside that record, e.g. `discord.webhookUrl`. */
  readonly field: string;
}

export interface UnsealDetail {
  readonly plaintext: string;
  /** keyId of the key that opened the value. */
  readonly keyId: string;
  /** False when a PREV key opened it — the caller should re-seal under the current key. */
  readonly current: boolean;
}

/** First 8 hex of sha256(key): a public fingerprint, never key material. */
export function secretBoxKeyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/**
 * Decode a 32-byte base64 key from an env value. Returns null when the value is
 * absent/blank or not exactly 32 bytes — the caller decides whether that is
 * "no key material" or "misconfigured", and logs the NAME only.
 */
export function decodeSecretBoxKey(value: string | undefined): Buffer | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
  const key = Buffer.from(trimmed, "base64");
  return key.length === SECRET_BOX_KEY_BYTES ? key : null;
}

/** HKDF-SHA256 a 32-byte key from a fallback secret; `info` separates the stores. */
export function deriveSecretBoxKey(secret: string, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), info, SECRET_BOX_KEY_BYTES));
}

/**
 * AAD bytes for `scope` and `field`, each length-prefixed so the encoding is
 * injective: `<len>:<scope>|<len>:<field>`, where each `<len>` is the decimal
 * count of that component's UTF-8 BYTES (the encoding the AAD itself is in,
 * so a decoder can take exactly that many bytes). A bare `scope|field` join
 * was not injective — the design's own scopes contain `|` (`<owner>|DISCORD`),
 * so `{scope:"0xabc|DISCORD", field:"destination"}` and
 * `{scope:"0xabc", field:"DISCORD|destination"}` produced identical bytes and
 * a value sealed under one opened under the other.
 */
function aadBytes(aad: SecretBoxAad): Buffer {
  if (!aad.scope || !aad.field) {
    throw new SecretBoxError("bad_aad", "secretBox: scope and field are both required");
  }
  const scopeLen = Buffer.byteLength(aad.scope, "utf8");
  const fieldLen = Buffer.byteLength(aad.field, "utf8");
  return Buffer.from(`${scopeLen}:${aad.scope}|${fieldLen}:${aad.field}`, "utf8");
}

export class SecretBox {
  public readonly keyId: string;
  public readonly prevKeyIds: readonly string[];
  private readonly prevKeys: readonly Buffer[];

  constructor(
    private readonly key: Buffer,
    prevKeys: readonly Buffer[] = [],
  ) {
    if (key.length !== SECRET_BOX_KEY_BYTES) {
      throw new SecretBoxError("malformed", `secretBox: key must be ${SECRET_BOX_KEY_BYTES} bytes`);
    }
    this.keyId = secretBoxKeyId(key);
    // A PREV equal to the current key adds nothing but a second identical try.
    this.prevKeys = prevKeys.filter((k) => k.length === SECRET_BOX_KEY_BYTES && !k.equals(key));
    this.prevKeyIds = this.prevKeys.map(secretBoxKeyId);
  }

  /** True when `value` carries the sealed prefix — NOT a validity check. */
  public static isSealed(value: string | undefined | null): boolean {
    return typeof value === "string" && value.startsWith(SECRET_BOX_PREFIX);
  }

  public seal(plaintext: string, aad: SecretBoxAad): string {
    const iv = randomBytes(SECRET_BOX_IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(aadBytes(aad));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${SECRET_BOX_PREFIX}${Buffer.concat([iv, tag, ct]).toString("base64")}`;
  }

  /** Open with the current key, then each PREV key. Throws SecretBoxError on any failure. */
  public unsealDetailed(sealed: string, aad: SecretBoxAad): UnsealDetail {
    if (!SecretBox.isSealed(sealed)) {
      throw new SecretBoxError("not_sealed", "secretBox: value does not carry the enc:v1: prefix");
    }
    const raw = Buffer.from(sealed.slice(SECRET_BOX_PREFIX.length), "base64");
    if (raw.length < SECRET_BOX_IV_BYTES + SECRET_BOX_TAG_BYTES) {
      throw new SecretBoxError("malformed", "secretBox: sealed value is too short");
    }
    const iv = raw.subarray(0, SECRET_BOX_IV_BYTES);
    const tag = raw.subarray(SECRET_BOX_IV_BYTES, SECRET_BOX_IV_BYTES + SECRET_BOX_TAG_BYTES);
    const ct = raw.subarray(SECRET_BOX_IV_BYTES + SECRET_BOX_TAG_BYTES);
    const aadBuf = aadBytes(aad);

    const candidates: Array<{ key: Buffer; current: boolean }> = [
      { key: this.key, current: true },
      ...this.prevKeys.map((key) => ({ key, current: false })),
    ];
    for (const candidate of candidates) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", candidate.key, iv);
        decipher.setAAD(aadBuf);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
        return { plaintext, keyId: secretBoxKeyId(candidate.key), current: candidate.current };
      } catch {
        // Wrong key, wrong AAD, or tampered bytes all surface as an auth failure;
        // GCM does not (and must not) say which. Try the next key.
      }
    }
    throw new SecretBoxError("unseal_failed", "secretBox: no configured key opens this value");
  }

  public unseal(sealed: string, aad: SecretBoxAad): string {
    return this.unsealDetailed(sealed, aad).plaintext;
  }
}

export interface SecretBoxSource {
  /** 32-byte base64 key (env value, e.g. OPS_NOTIFY_CONFIG_KEY / ALERTS_CONTACT_KEY). */
  readonly key?: string | undefined;
  /** Previous key in the same format, accepted for unseal only. */
  readonly prevKey?: string | undefined;
  /** Secret to HKDF a key from when `key` is absent (ops store: MONITOR_INGEST_TOKEN). */
  readonly fallbackSecret?: string | undefined;
  /** HKDF info for the derived key. Required whenever `fallbackSecret` is used. */
  readonly hkdfInfo?: string | undefined;
}

export type SecretBoxKeySource = "env" | "derived";

export type SecretBoxResolution =
  | { readonly box: SecretBox; readonly keySource: SecretBoxKeySource; readonly warnings: readonly string[] }
  | { readonly box: null; readonly reason: string; readonly warnings: readonly string[] };

/**
 * Turn env values into a box, or into an explicit "no key material" answer.
 * A SET but malformed dedicated key is a refusal, not a silent fall-through to
 * the derived key: the operator typed something, and guessing which key they
 * meant would produce a box that seals under a key nobody can reproduce.
 * Messages name fields, never values.
 */
export function resolveSecretBox(source: SecretBoxSource): SecretBoxResolution {
  const warnings: string[] = [];
  const prevKeys: Buffer[] = [];
  if (source.prevKey?.trim()) {
    const prev = decodeSecretBoxKey(source.prevKey);
    if (prev) prevKeys.push(prev);
    else warnings.push("previous key is set but is not 32 bytes of base64 — ignored");
  }

  if (source.key?.trim()) {
    const key = decodeSecretBoxKey(source.key);
    if (!key) return { box: null, reason: "dedicated key is set but is not 32 bytes of base64", warnings };
    return { box: new SecretBox(key, prevKeys), keySource: "env", warnings };
  }

  if (source.fallbackSecret?.trim()) {
    if (!source.hkdfInfo) return { box: null, reason: "fallback secret given without an HKDF info label", warnings };
    const key = deriveSecretBoxKey(source.fallbackSecret, source.hkdfInfo);
    return { box: new SecretBox(key, prevKeys), keySource: "derived", warnings };
  }

  return { box: null, reason: "no key material configured", warnings };
}
