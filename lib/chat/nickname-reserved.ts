/**
 * Chat nickname rules + reserved words that block staff/impersonation names.
 * Safe for client + server (no Node/Redis imports).
 */

import { canonicalName } from "@/lib/identity/canonical-name";

export const CHAT_NICKNAME_MIN_LENGTH = 3;
export const CHAT_NICKNAME_MAX_LENGTH = 20;

/** Allowed display characters: letters, numbers, underscore. */
export const CHAT_NICKNAME_PATTERN = /^[A-Za-z0-9_]{3,20}$/;

/**
 * Blocked tokens. A nickname is rejected if any of these appear as a contiguous
 * substring in the alphanumeric-only form (case-insensitive), so e.g. "NestDev",
 * "support_help", and "TeamLead" are all blocked.
 */
export const CHAT_NICKNAME_RESERVED_WORDS = [
  // Nest / product
  "nest",
  "official",
  // Staff / roles
  "dev",
  "devs",
  "developer",
  "developers",
  "development",
  "support",
  "supports",
  "supporter",
  "team",
  "teams",
  "staff",
  "admin",
  "admins",
  "administrator",
  "administrators",
  "mod",
  "mods",
  "moderator",
  "moderators",
  "owner",
  "owners",
  "founder",
  "founders",
  "employee",
  "employees",
  "agent",
  "agents",
  "helpdesk",
  "customer",
  "customerservice",
  "operations",
  "security",
  "compliance",
  // Impersonation / authority
  "system",
  "bot",
  "bots",
  "verified",
  "verify",
  "verification",
  "authority",
  "management",
  "manager",
  "managers",
] as const;

/** Compact form used for reserved-word matching (lowercase letters+digits only). */
export function nicknameMatchKey(nickname: string): string {
  // canonicalName drops accents and folds look-alike letters for staff matching.
  // Only this key is compared, so international display names themselves are
  // never altered and continue through the profile validator.
  return canonicalName(nickname).replace(/[^a-z0-9]/g, "");
}

/** Case-insensitive uniqueness key (keeps underscores). */
export function nicknameUniqueKey(nickname: string): string {
  return nickname.trim().toLowerCase();
}

export function findReservedNicknameWord(nickname: string): string | null {
  const compact = nicknameMatchKey(nickname);
  if (!compact) return null;
  for (const word of CHAT_NICKNAME_RESERVED_WORDS) {
    if (compact.includes(word)) return word;
  }
  return null;
}

export type NicknameValidationError =
  | "empty"
  | "too_short"
  | "too_long"
  | "invalid_chars"
  | "reserved";

export function validateChatNickname(
  raw: string,
  options?: { bypassReserved?: boolean },
): { ok: true; nickname: string } | { ok: false; error: NicknameValidationError; reservedWord?: string } {
  const nickname = raw.trim();
  if (!nickname) return { ok: false, error: "empty" };
  if (nickname.length < CHAT_NICKNAME_MIN_LENGTH) return { ok: false, error: "too_short" };
  if (nickname.length > CHAT_NICKNAME_MAX_LENGTH) return { ok: false, error: "too_long" };
  if (!CHAT_NICKNAME_PATTERN.test(nickname)) return { ok: false, error: "invalid_chars" };

  if (!options?.bypassReserved) {
    const reservedWord = findReservedNicknameWord(nickname);
    if (reservedWord) return { ok: false, error: "reserved", reservedWord };
  }

  return { ok: true, nickname };
}

export function nicknameValidationMessage(
  result: Exclude<ReturnType<typeof validateChatNickname>, { ok: true }>,
): string {
  switch (result.error) {
    case "empty":
      return "Nickname is required";
    case "too_short":
      return `Nickname must be at least ${CHAT_NICKNAME_MIN_LENGTH} characters`;
    case "too_long":
      return `Nickname must be at most ${CHAT_NICKNAME_MAX_LENGTH} characters`;
    case "invalid_chars":
      return "Nickname may only use letters, numbers, and underscores";
    case "reserved":
      return result.reservedWord
        ? `Nickname cannot contain reserved word “${result.reservedWord}”`
        : "Nickname uses a reserved word";
    default:
      return "Invalid nickname";
  }
}
