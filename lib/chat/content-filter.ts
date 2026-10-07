/**
 * Chat content filter — owner ruling 2026-08-25: absolutely no links, no
 * invisible-character tricks, temp-mute for spam (the mute itself lives in
 * lib/chat/spam-guard.ts).
 *
 * Two-stage design:
 *  - `sanitizeChatBody` strips characters that are never legitimate in chat
 *    (zero-width, bidi overrides, C0/C1 controls). The SANITIZED text is what
 *    gets stored, so no message can carry those to other clients, moderation
 *    tools, or any future AI consumer of chat history. Other invisible
 *    characters that emoji and some scripts need (variation selectors, tag
 *    sequences, fillers) stay in the stored text.
 *  - `findBlockedContent` runs link detection on an aggressively normalized
 *    copy (NFKC, every default-ignorable character dropped, lowercase) so
 *    confusable/spaced-out obfuscations collapse onto the plain form before
 *    matching. The normalized copy is never stored — NFKC would mangle
 *    legitimate text.
 */

/**
 * Zero-width characters (200B-200F), word joiners (2060-2064), bidi
 * overrides (202A-202E, 2066-2069), BOM, soft hyphen, and C0/C1 controls —
 * except tab, newline and CR, which are legitimate text.
 */
const INVISIBLES =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/**
 * TLDs that make a bare "word.tld" read as a link. Deliberately a list, not
 * `\.[a-z]{2,}` — that would eat "e.g.", "node.js", "u.s." and half of
 * ordinary punctuation-adjacent prose. Extend as spam adapts.
 */
const LINK_TLDS =
  "com|net|org|io|xyz|app|dev|fi|gg|me|co|ai|so|sh|to|tv|cc|info|biz|site|online|pro|club|fun|top|vip|link|live|store|trade|exchange|finance|cash|money|casino|bet|wtf|lol|pw|ly|gl|be|is|us|uk|ru|cn|de|eu|in|jp|fr|it|nl|br|tel|social|network|digital|world|zone|life|today|run|codes";

const LINK_PATTERNS: { reason: string; re: RegExp }[] = [
  { reason: "url-scheme", re: /\b(?:https?|ftps?|wss?|ipfs|ipns|file|ssh|magnet):(?:\/\/|\?)/ },
  { reason: "obfuscated-scheme", re: /\bh[x*#]{2}ps?\b|\bhttps?\s*:\s*\/\s*\// },
  { reason: "www", re: /\bwww\s*\.\s*[a-z0-9]/ },
  {
    reason: "bare-domain",
    re: new RegExp(
      String.raw`(?<![\w.])[a-z0-9](?:[a-z0-9-]{0,63})?\s*\.\s*(?:${LINK_TLDS})(?![a-z0-9])`,
    ),
  },
  {
    // Hosts with subdomains ("login.evil.com", "app.uniswap.org"), which the
    // single-label rule above cannot see. Whitespace may come before a dot but
    // never after one, so "login .evil .com" is caught while abbreviations in
    // prose ("e.g. so cool", "i.e. it works", "a.m. to p.m.") are not.
    reason: "multi-label",
    re: new RegExp(
      String.raw`(?<![\w.])(?:[a-z0-9](?:[a-z0-9-]{0,63})?\s*\.)+(?:${LINK_TLDS})(?![a-z0-9])`,
    ),
  },
  {
    // The same hosts with whitespace after the final dot ("app.uniswap. org"),
    // which a single-label host may have. The label before that dot must start
    // with a letter and run three characters or more, so abbreviations
    // ("e.g. so", "Ph.D. in"), file names ("node.js. so") and times
    // ("10.30am. so") still pass.
    reason: "multi-label",
    re: new RegExp(
      String.raw`(?<![\w.])(?:[a-z0-9](?:[a-z0-9-]{0,63})?\s*\.)+[a-z][a-z0-9-]{2,63}\s*\.\s+(?:${LINK_TLDS})(?![a-z0-9])`,
    ),
  },
  {
    reason: "dot-obfuscation",
    re: /[([{]\s*(?:dot|\.)\s*[)\]}]|\b[a-z0-9-]{2,}\s+dot\s+[a-z]{2,}\b/,
  },
  { reason: "punycode", re: /\bxn--/ },
];

/**
 * What gets STORED: original text minus invisibles/controls, whitespace
 * trimmed at the edges. Returns "" for a message that was nothing but
 * invisible characters (caller rejects it).
 */
export function sanitizeChatBody(raw: string): string {
  return raw.replace(INVISIBLES, "").trim();
}

export interface BlockedContent {
  /** Machine reason (logged / tested), not user-facing copy. */
  reason: string;
}

/**
 * Link detection over the sanitized body. Call with the output of
 * `sanitizeChatBody` — sanitation already removed the invisible characters
 * that would otherwise split a URL into unmatchable pieces.
 */
export function findBlockedContent(sanitized: string): BlockedContent | null {
  // Default-ignorable characters (a combining grapheme joiner, a variation
  // selector, a tag, a Hangul filler) render as nothing or as a blank, so one
  // beside a dot hid a link from every rule; the braille blank reads as a space.
  const normalized = sanitized
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/\u2800/g, " ")
    .replace(/[\u3002\uFF0E\uFF61]/g, ".")
    .toLowerCase();
  for (const { reason, re } of LINK_PATTERNS) {
    if (re.test(normalized)) return { reason };
  }
  return null;
}

/** User-facing copy for a blocked message (owner may reword). */
export const LINK_BLOCKED_MESSAGE = "Links aren't allowed in chat.";
