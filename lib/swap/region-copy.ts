/**
 * Copy for the swap region block, shared by the server's 451 body and the swap
 * ticket so both say exactly the same thing.
 *
 * Client-safe: plain functions, no imports. The wording is the owner's ruling of
 * 2026-10-07, verbatim (docs/AURORA.md, SWAP TICKET REGION STATE).
 */

const MAX_TICKER_CHARS = 16;

/** Control (Cc) and format (Cf) characters: C0/C1 controls, bidi overrides and isolates, zero-width joiners. */
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;
const SPACE = /\s/u;

/**
 * Sanitized display ticker: strips control/format characters (bidi overrides
 * included), collapses whitespace, and caps the length at 16 characters
 * (15 + "…"). On-chain symbol() is deployer-controlled, and this chain has
 * 32 KB symbols (CLAUDE.md), so the input is walked only as far as needed.
 * Returns null when nothing printable is left.
 */
export function regionTicker(symbol: string | null | undefined): string | null {
  if (typeof symbol !== "string" || symbol.length === 0) return null;
  const out: string[] = [];
  let pendingSpace = false;
  for (const ch of symbol) {
    if (INVISIBLE.test(ch)) continue;
    if (SPACE.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out.push(" ");
      pendingSpace = false;
    }
    out.push(ch);
    if (out.length > MAX_TICKER_CHARS) break;
  }
  if (out.length === 0) return null;
  if (out.length <= MAX_TICKER_CHARS) return out.join("");
  return `${out.slice(0, MAX_TICKER_CHARS - 1).join("").trimEnd()}…`;
}

/**
 * The region block's one message, the same for every Stock Token: the primary
 * button's label while the ticket is blocked, and the 451 body's `error`.
 * Owner ruling 2026-10-07, verbatim. The blocked token itself travels as data
 * (the 451 body's `token`), never inside the copy.
 */
export const REGION_BLOCK_MESSAGE = "Tokenized Stock not available in your region";
