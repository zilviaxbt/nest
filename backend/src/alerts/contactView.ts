import { TELEGRAM_CHAT_ID_RE } from "../notify/telegramApi";
import type { AlertContact, AlertContactView, AlertExternalChannel } from "../types";
import { scrubAlertLabel } from "./params";

/**
 * The ONLY shape a contact leaves the backend in (mirror of
 * lib/alerts-shared AlertContactDto). Built field by field from display data
 * — never from `destination` for a sealed channel, and never by spreading the
 * row — so neither the sealed value nor its plaintext can ride along.
 *
 * Display per owner ruling U3: Telegram reads "@username", falling back to the
 * chat id (an identifier the owner already holds); Discord reads the webhook's
 * own name plus "#…" and the last 4 digits of the webhook id.
 */

const EXTERNAL: ReadonlySet<string> = new Set<AlertExternalChannel>(["TELEGRAM", "DISCORD"]);

/** Masked view, or null for a channel that has no linking surface (EMAIL/SMS stubs). */
export function toAlertContactView(contact: AlertContact): AlertContactView | null {
  if (!EXTERNAL.has(contact.channel)) return null;
  const channel = contact.channel as AlertExternalChannel;
  const label = contact.label === null ? null : scrubAlertLabel(contact.label);
  return {
    channel,
    name: channel === "TELEGRAM" ? (label ?? telegramChatIdOrNull(contact.destination)) : label,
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

/** The stored Telegram destination is the bare chat id; anything else is not shown. */
function telegramChatIdOrNull(destination: string): string | null {
  return TELEGRAM_CHAT_ID_RE.test(destination) ? destination : null;
}

/** "#…4821" from the probe's webhook id (a public snowflake), or null when the probe gave none. */
function discordHint(meta: Record<string, unknown>): string | null {
  const id = meta.webhookId;
  if (typeof id !== "string" || !/^\d{4,20}$/.test(id)) return null;
  return `#…${id.slice(-4)}`;
}
