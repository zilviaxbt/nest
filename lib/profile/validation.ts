/**
 * Profile content rules: display names and bios are PUBLIC user-generated
 * text rendered on the explorer, so everything here is enforced server-side
 * (the client may reuse it for friendlier inline errors).
 *
 * Safe for client + server (no Node/Redis imports).
 *
 * Sanitization idiom follows lib/chat: strip control characters, honor the
 * chat reserved-word list for staff/impersonation names, plain text only.
 */

import { findReservedNicknameWord } from "@/lib/chat/nickname-reserved";

export const PROFILE_DISPLAY_NAME_MIN_LENGTH = 2;
export const PROFILE_DISPLAY_NAME_MAX_LENGTH = 32;
export const PROFILE_BIO_MAX_LENGTH = 280;
export const PROFILE_BIO_MAX_NEWLINES = 4;

/**
 * C0/C1 control characters except "\n" (U+000A), which the bio permits and the
 * display-name path collapses away with the whitespace pass below.
 */
const CONTROL_CHARS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;

/**
 * Invisible and direction-override characters used to spoof names (RTL
 * override renders "gro.tsen" reversed) or pad them invisibly: soft hyphen,
 * Arabic letter mark, zero-width space, LRM/RLM, bidi embeds/overrides,
 * word joiner + invisible operators, bidi isolates, BOM. ZWJ/ZWNJ
 * (U+200D/U+200C) are kept: emoji sequences and joining scripts legitimately
 * need them — the visible-length check below stops names made only of joiners.
 */
const INVISIBLE_OR_BIDI =
  /[\u00AD\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** Unicode format characters (includes ZWJ/ZWNJ) — invisible on their own. */
const FORMAT_CHARS = /\p{Cf}/gu;

export type ProfileValidationError =
  | "empty"
  | "too_short"
  | "too_long"
  | "too_many_lines"
  | "reserved";

export type ProfileValidationResult =
  | { ok: true; value: string }
  | { ok: false; error: ProfileValidationError; reservedWord?: string };

function stripDangerous(raw: string): string {
  return raw.replace(CONTROL_CHARS, "").replace(INVISIBLE_OR_BIDI, "");
}

/** Length as strangers perceive it: format characters render as nothing. */
function visibleLength(value: string): number {
  return value.replace(FORMAT_CHARS, "").length;
}

/**
 * Display name: 2–32 chars after trim, control/bidi/zero-width stripped,
 * whitespace collapsed, chat reserved words (dev, support, nest, …) blocked.
 * Returns the sanitized value to store — never store the raw input.
 */
export function validateProfileDisplayName(raw: string): ProfileValidationResult {
  const value = stripDangerous(raw).replace(/\s+/g, " ").trim();

  if (visibleLength(value) === 0) return { ok: false, error: "empty" };
  if (visibleLength(value) < PROFILE_DISPLAY_NAME_MIN_LENGTH) {
    return { ok: false, error: "too_short" };
  }
  if (value.length > PROFILE_DISPLAY_NAME_MAX_LENGTH) return { ok: false, error: "too_long" };

  const reservedWord = findReservedNicknameWord(value);
  if (reservedWord) return { ok: false, error: "reserved", reservedWord };

  return { ok: true, value };
}

/**
 * Bio: optional plain text up to 280 chars, at most 4 newlines, same
 * control-character stripping as names. Empty is fine (profile without a bio).
 */
export function validateProfileBio(raw: string): ProfileValidationResult {
  const value = stripDangerous(raw.replace(/\r\n?/g, "\n")).trim();

  if (value.length > PROFILE_BIO_MAX_LENGTH) return { ok: false, error: "too_long" };
  const newlines = (value.match(/\n/g) ?? []).length;
  if (newlines > PROFILE_BIO_MAX_NEWLINES) return { ok: false, error: "too_many_lines" };

  return { ok: true, value };
}

export function profileValidationMessage(
  field: "displayName" | "bio",
  result: Exclude<ProfileValidationResult, { ok: true }>,
): string {
  const label = field === "displayName" ? "Display name" : "Bio";
  switch (result.error) {
    case "empty":
      return `${label} is required`;
    case "too_short":
      return `${label} must be at least ${PROFILE_DISPLAY_NAME_MIN_LENGTH} visible characters`;
    case "too_long":
      return field === "displayName"
        ? `Display name must be at most ${PROFILE_DISPLAY_NAME_MAX_LENGTH} characters`
        : `Bio must be at most ${PROFILE_BIO_MAX_LENGTH} characters`;
    case "too_many_lines":
      return `Bio can have at most ${PROFILE_BIO_MAX_NEWLINES} line breaks`;
    case "reserved":
      return result.reservedWord
        ? `Display name cannot contain reserved word “${result.reservedWord}”`
        : `${label} uses a reserved word`;
    default:
      return `Invalid ${field === "displayName" ? "display name" : "bio"}`;
  }
}
