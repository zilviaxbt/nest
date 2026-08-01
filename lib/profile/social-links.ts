/**
 * Owner-declared social handles (X/Twitter, Telegram): normalize whatever a
 * user pastes — "@handle", a bare handle, or a full profile URL — into the
 * HANDLE ALONE, or reject it with a human-readable reason.
 *
 * SECURITY MODEL: we store handles only, never URLs. Outbound links are
 * constructed from the validated handle by {@link xUrl}/{@link telegramUrl}
 * at render time, so no user-supplied URL can ever become an href (that is
 * the phishing / open-redirect vector this module exists to close). The
 * handle alphabets are strict ASCII, which also kills unicode-homoglyph
 * spoofing at the door.
 *
 * The wallet behind a profile is signature-verified; these handles are merely
 * CLAIMS by that verified owner — the UI must present them as owner-declared,
 * never platform-verified.
 *
 * Safe for client + server (no Node imports). Server-side validation in
 * POST /api/profile is authoritative; the client reuses these functions for
 * friendlier inline errors.
 */

export type SocialLinkResult = { ok: true; handle: string } | { ok: false; reason: string };

/** X (Twitter) handle: 1–15 word characters. ASCII only — by design. */
const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/**
 * Telegram handle: 5–32 word characters, first one a letter (Telegram's own
 * rule; their no-double-underscore nicety is deliberately not enforced).
 */
const TELEGRAM_HANDLE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/**
 * Profile-URL shapes we accept per platform: optional scheme, optional
 * www/m/mobile label, a known host, then the first path segment (query, hash
 * and deeper path segments are ignored). Anchored at the start so a hostile
 * host can never smuggle a known one deeper in the string
 * ("https://evil.com/x.com/foo" does NOT match).
 */
const X_URL = /^(?:https?:\/\/)?(?:(?:www|m|mobile)\.)?(?:x\.com|twitter\.com)\/([^/?#]+)/i;
const TELEGRAM_URL = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([^/?#]+)/i;

/** Anything scheme-like ("javascript:…", "https:…") or path-like. */
const URL_ISH = /^[a-z][a-z0-9+.-]*:|\//i;

function normalizeHandle(
  raw: string,
  urlPattern: RegExp,
  handlePattern: RegExp,
  reasons: { notAUrlWeKnow: string; badHandle: string },
): SocialLinkResult {
  const input = raw.trim();
  if (!input) return { ok: false, reason: "Enter a handle or profile link" };

  let candidate: string;
  const urlMatch = urlPattern.exec(input);
  if (urlMatch) {
    candidate = urlMatch[1];
  } else if (URL_ISH.test(input)) {
    // Looks like a URL (or a scheme'd string like "javascript:…") but not a
    // profile URL on this platform's hosts — never mine a handle out of that.
    return { ok: false, reason: reasons.notAUrlWeKnow };
  } else {
    candidate = input;
  }
  if (candidate.startsWith("@")) candidate = candidate.slice(1);

  if (!handlePattern.test(candidate)) return { ok: false, reason: reasons.badHandle };
  return { ok: true, handle: candidate };
}

/** "@handle", bare handle, or x.com/twitter.com profile URL → the handle. */
export function normalizeXHandle(raw: string): SocialLinkResult {
  return normalizeHandle(raw, X_URL, X_HANDLE, {
    notAUrlWeKnow: "That doesn't look like an X profile — paste an x.com link or just the @handle",
    badHandle: "X handles are 1–15 letters, numbers or underscores",
  });
}

/** "@handle", bare handle, or t.me/telegram.me profile URL → the handle. */
export function normalizeTelegramHandle(raw: string): SocialLinkResult {
  return normalizeHandle(raw, TELEGRAM_URL, TELEGRAM_HANDLE, {
    notAUrlWeKnow:
      "That doesn't look like a Telegram profile — paste a t.me link or just the @handle",
    badHandle: "Telegram handles are 5–32 letters, numbers or underscores, starting with a letter",
  });
}

/**
 * The ONLY way an X link leaves this codebase: constructed from a validated
 * handle. encodeURIComponent is defense in depth — validated handles are
 * plain word characters already.
 */
export function xUrl(handle: string): string {
  return `https://x.com/${encodeURIComponent(handle)}`;
}

/** The ONLY way a Telegram link leaves this codebase. See {@link xUrl}. */
export function telegramUrl(handle: string): string {
  return `https://t.me/${encodeURIComponent(handle)}`;
}
