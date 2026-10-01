import { decodeSecretBoxKey } from "../notify/secretBox";
import { parseTelegramBotToken } from "../notify/telegramApi";
import type { AlertExternalChannel, AlertsConfig, NestRole } from "../types";

/**
 * Whether THIS process can serve each external channel — the single answer
 * the boot warnings, the capability read and the dispatcher share. A channel
 * whose flag is on but whose credentials are missing reports unavailable and
 * delivers nothing; it never guesses (the no-treasury⇒NO_FEE pattern).
 *
 * What a role needs differs, because the two halves of a channel live on
 * different roles:
 *   - Telegram: the explorer role sends and runs the link poller, so it needs
 *     ALERTS_TELEGRAM_BOT_TOKEN; the api role builds the t.me deep link, so it
 *     needs ALERTS_TELEGRAM_BOT_USERNAME (and never the token).
 *   - Discord: the api role seals a pasted webhook on save and the explorer
 *     role opens it to send, so both need ALERTS_CONTACT_KEY.
 * Roles that run neither half (indexer) report every channel unavailable
 * with nothing missing. Availability is per process: the api role cannot see
 * whether the explorer role holds the token.
 */

export interface ExternalChannelStatus {
  /** The channel's flag. */
  readonly enabled: boolean;
  /** Flag on AND this role holds everything it needs. */
  readonly available: boolean;
  /** Env var NAMES this role lacks or holds malformed; empty while the flag is off. */
  readonly missing: readonly string[];
}

export type ExternalChannelAvailability = Readonly<Record<AlertExternalChannel, ExternalChannelStatus>>;

/** Telegram bot usernames: 5–32 chars, letter first, letters/digits/underscore. */
export const TELEGRAM_BOT_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

function status(enabled: boolean, servesAny: boolean, missing: string[]): ExternalChannelStatus {
  if (!enabled || !servesAny) return { enabled, available: false, missing: [] };
  return { enabled, available: missing.length === 0, missing };
}

export function resolveExternalChannels(alerts: AlertsConfig, role: NestRole): ExternalChannelAvailability {
  const runsApi = role === "api" || role === "all";
  const runsExplorer = role === "explorer" || role === "all";

  const telegramMissing: string[] = [];
  if (runsExplorer && !(alerts.telegramBotToken && parseTelegramBotToken(alerts.telegramBotToken))) {
    telegramMissing.push("ALERTS_TELEGRAM_BOT_TOKEN");
  }
  if (runsApi && !(alerts.telegramBotUsername && TELEGRAM_BOT_USERNAME_RE.test(alerts.telegramBotUsername))) {
    telegramMissing.push("ALERTS_TELEGRAM_BOT_USERNAME");
  }

  const discordMissing: string[] = [];
  if ((runsApi || runsExplorer) && !decodeSecretBoxKey(alerts.contactKey)) {
    discordMissing.push("ALERTS_CONTACT_KEY");
  }

  return {
    TELEGRAM: status(alerts.telegramEnabled, runsApi || runsExplorer, telegramMissing),
    DISCORD: status(alerts.discordEnabled, runsApi || runsExplorer, discordMissing),
  };
}
