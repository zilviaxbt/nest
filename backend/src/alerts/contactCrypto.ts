import { createHash } from "node:crypto";

import { SecretBox, SecretBoxError, resolveSecretBox, type SecretBoxAad } from "../notify/secretBox";
import type { AlertContactChannel } from "../types";
import { normalizeOwner } from "./params";

/**
 * At-rest handling of an alert contact's destination (alert_contacts.destination).
 *
 * DISCORD destinations are webhook URLs — bearer secrets — and are stored
 * sealed by the shared secretBox under ALERTS_CONTACT_KEY (unseal-only
 * ALERTS_CONTACT_KEY_PREV during a rotation). The seal is bound to the row it
 * belongs to: scope = the owner wallet (checksummed, so any casing of the same
 * wallet opens it), field = `<CHANNEL>:destination`. TELEGRAM destinations are
 * chat ids — identifiers, not credentials — and are stored as-is, so the
 * Telegram channel needs no key at all.
 *
 * The key is DEDICATED: no HKDF fallback from another secret. Deriving it from
 * an unrelated token would tie every user's webhook to that token's rotation.
 *
 * Lookups never go through the stored value (a seal carries a random IV, so
 * the same URL seals differently every time): they use
 * {@link contactDestinationHash} of the plaintext, written beside it.
 */

/** Channels whose destination is a bearer secret, stored sealed. */
const SEALED_CHANNELS: ReadonlySet<AlertContactChannel> = new Set<AlertContactChannel>(["DISCORD"]);

export function isSealedContactChannel(channel: AlertContactChannel): boolean {
  return SEALED_CHANNELS.has(channel);
}

/**
 * sha256 hex of the PLAINTEXT destination — the destination lookup key.
 * Callers hash the canonical form (validateDiscordWebhookUrl's `url`, the
 * chat id as Telegram sends it), or the same destination hashes two ways.
 */
export function contactDestinationHash(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex");
}

export type ContactCryptoErrorCode =
  | "no_key"
  | "bad_owner"
  | "not_sealed"
  | "unexpected_sealed"
  | "unseal_failed";

/** Messages name the failure, never a destination. */
export class ContactCryptoError extends Error {
  constructor(
    public readonly code: ContactCryptoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ContactCryptoError";
  }
}

export interface EncodedContactDestination {
  /** What goes in alert_contacts.destination. */
  readonly destination: string;
  /** What goes in alert_contacts.destination_hash. */
  readonly destinationHash: string;
}

export interface DecodedContactDestination {
  readonly plaintext: string;
  /**
   * False when ALERTS_CONTACT_KEY_PREV opened it — re-seal under the current
   * key. Always true for an unsealed channel.
   */
  readonly current: boolean;
}

export class ContactCrypto {
  constructor(private readonly box: SecretBox | null) {}

  /** True when a key is configured — required for any sealed channel. */
  public get canSeal(): boolean {
    return this.box !== null;
  }

  /** Public fingerprint of the current key (first 8 hex of its sha256), or null. */
  public get keyId(): string | null {
    return this.box?.keyId ?? null;
  }

  /** Turn a validated, canonical plaintext destination into its stored form + lookup hash. */
  public encodeDestination(
    owner: string,
    channel: AlertContactChannel,
    plaintext: string,
  ): EncodedContactDestination {
    const destinationHash = contactDestinationHash(plaintext);
    if (!isSealedContactChannel(channel)) return { destination: plaintext, destinationHash };
    if (SecretBox.isSealed(plaintext)) {
      throw new ContactCryptoError("unexpected_sealed", `contactCrypto: ${channel} destination is already sealed`);
    }
    return { destination: this.requireBox(channel).seal(plaintext, aadFor(owner, channel)), destinationHash };
  }

  /** Recover the plaintext destination from its stored form. Throws ContactCryptoError. */
  public decodeDestination(owner: string, channel: AlertContactChannel, stored: string): DecodedContactDestination {
    if (!isSealedContactChannel(channel)) {
      // A sealed value on a plain channel is a bug or a tamper; sending the
      // ciphertext as a chat id would be a guess either way.
      if (SecretBox.isSealed(stored)) {
        throw new ContactCryptoError("unexpected_sealed", `contactCrypto: ${channel} destination is unexpectedly sealed`);
      }
      return { plaintext: stored, current: true };
    }
    if (!SecretBox.isSealed(stored)) {
      throw new ContactCryptoError("not_sealed", `contactCrypto: ${channel} destination is not sealed`);
    }
    const box = this.requireBox(channel);
    try {
      const opened = box.unsealDetailed(stored, aadFor(owner, channel));
      return { plaintext: opened.plaintext, current: opened.current };
    } catch (err) {
      if (err instanceof SecretBoxError) {
        throw new ContactCryptoError("unseal_failed", `contactCrypto: ${channel} destination did not open (${err.code})`);
      }
      throw err;
    }
  }

  private requireBox(channel: AlertContactChannel): SecretBox {
    if (!this.box) {
      throw new ContactCryptoError("no_key", `contactCrypto: ALERTS_CONTACT_KEY is required for ${channel}`);
    }
    return this.box;
  }
}

/** The secretBox scope/field for one contact row; the AAD byte encoding stays inside secretBox. */
function aadFor(owner: string, channel: AlertContactChannel): SecretBoxAad {
  const scope = normalizeOwner(owner);
  if (!scope) throw new ContactCryptoError("bad_owner", "contactCrypto: owner is not a wallet address");
  return { scope, field: `${channel}:destination` };
}

export interface ContactCryptoKeys {
  /** ALERTS_CONTACT_KEY — 32 bytes, base64. */
  readonly key?: string | undefined;
  /** ALERTS_CONTACT_KEY_PREV — unseal-only during a rotation. */
  readonly prevKey?: string | undefined;
}

export interface ContactCryptoResolution {
  readonly crypto: ContactCrypto;
  /** Why sealing is unavailable (no key / malformed key); undefined when it is available. */
  readonly reason?: string;
  /** Non-fatal key problems (a malformed PREV key is ignored). Names fields, never values. */
  readonly warnings: readonly string[];
}

/**
 * Build the process's ContactCrypto from the two env values. Always returns
 * one: without a usable key it still encodes/decodes the unsealed channels and
 * refuses the sealed ones (`no_key`), which is what lets Telegram run while
 * Discord reports unavailable.
 */
export function resolveContactCrypto(keys: ContactCryptoKeys): ContactCryptoResolution {
  const resolved = resolveSecretBox({ key: keys.key, prevKey: keys.prevKey });
  if (resolved.box) return { crypto: new ContactCrypto(resolved.box), warnings: resolved.warnings };
  return { crypto: new ContactCrypto(null), reason: resolved.reason, warnings: resolved.warnings };
}
