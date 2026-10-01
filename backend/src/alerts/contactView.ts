import { TELEGRAM_CHAT_ID_RE } from "../notify/telegramApi";
import type { AlertContact, AlertContactView, AlertExternalChannel } from "../types";
import { scrubAlertLabel } from "./params";

/**
 * The ONLY shape a contact leaves the backend in (mirror of
 * lib/alerts-shared AlertContactDto). Built field by field from display data
 * — never from `destination`, and never by spreading the row — so neither the
 * sealed value, its plaintext, nor a full Telegram chat id can ride along.
 *
 * Display per owner ruling U3: Telegram reads "@username"; Discord reads the
 * webhook's own name plus "#…" and the last 4 digits of the webhook id.
 *
 * A Telegram chat with no usable name reads "…" plus the last 4 digits of its
 * chat id (owner-ruling default; U3 names no copy for that case). The full id
 * is never served: linking is a bearer deep link, so the wallet that minted the
 * code is not necessarily the Telegram user who pressed Start, and for a DM the
 * chat id IS that user's Telegram id.
 */

const EXTERNAL: ReadonlySet<string> = new Set<AlertExternalChannel>(["TELEGRAM", "DISCORD"]);

/** Digits shown of a Telegram chat id; an id this short or shorter is not shown at all. */
const TELEGRAM_CHAT_ID_TAIL = 4;

/** Masked view, or null for a channel that has no linking surface (EMAIL/SMS stubs). */
export function toAlertContactView(contact: AlertContact): AlertContactView | null {
  if (!EXTERNAL.has(contact.channel)) return null;
  const channel = contact.channel as AlertExternalChannel;
  const label = contact.label === null ? null : scrubAlertLabel(contact.label);
  return {
    channel,
    name: channel === "TELEGRAM" ? (label ?? telegramChatIdTail(contact.destination)) : label,
    hint: channel === "DISCORD" ? discordHint(contact.meta) : null,
    verified: contact.verified,
    enabled: contact.enabled,
    suspendReason: contact.suspendedAt === null ? null : contact.suspendReason,
    suspendedAt: contact.suspendedAt,
    createdAt: contact.createdAt,
    lastDeliveredAt: contact.lastDeliveredAt,
    verifyExpiresAt: contact.verified ? null : contact.verifyExpiresAt,
  };
}

/** "…4321" from a bare chat id; null for anything else, or an id no longer than its tail. */
function telegramChatIdTail(destination: string): string | null {
  if (!TELEGRAM_CHAT_ID_RE.test(destination)) return null;
  const digits = destination.replace(/^-/, "");
  return digits.length > TELEGRAM_CHAT_ID_TAIL ? `…${digits.slice(-TELEGRAM_CHAT_ID_TAIL)}` : null;
}

/** "#…4821" from the probe's webhook id (a public snowflake), or null when the probe gave none. */
function discordHint(meta: Record<string, unknown>): string | null {
  const id = meta.webhookId;
  if (typeof id !== "string" || !/^\d{4,20}$/.test(id)) return null;
  return `#…${id.slice(-4)}`;
}
