/**
 * Identity key for staff and impersonation matching. Compatibility forms,
 * accents and common Latin look-alike letters fold onto plain Latin letters, so
 * "аdmin" (Cyrillic а), "ａｄｍｉｎ", "άdmin", "admın", "ᴀᴅᴍɪɴ" and "ᎪᎠMIN" all
 * read as "admin". Other scripts remain valid display text; this is not an
 * ASCII-name validator, and the key is never shown or stored.
 *
 * The order is load-bearing:
 *  1. NFKD first, so a precomposed accent on a non-Latin letter ("ά", "ѐ")
 *     splits into a base letter the tables know plus a combining mark. NFKC
 *     would recompose it and the tables would miss it.
 *  2. Drop every combining mark and format character.
 *  3. Fold capitals whose lowercase form stops looking Latin BEFORE lowercasing:
 *     Greek Ν reads as N but ν as v, and Cherokee Ꭺ reads as A but lowercases
 *     to a letter no table knows.
 *  4. Lowercase, then fold the small look-alikes.
 *
 * Tables never close the space; a UTS #39 skeleton or a mixed-script rule
 * would. They cover the scripts that are cheapest to abuse. The Cherokee and
 * Lisu rows are the entries of Unicode's confusables.txt (18.0) that land on a
 * Latin letter once marks are dropped.
 */

/** Small look-alikes, matched after lowercasing. */
const CONFUSABLES: Record<string, string> = {
  "а": "a", "ɑ": "a", "α": "a", "в": "b", "β": "b", "с": "c", "ϲ": "c",
  "ԁ": "d", "е": "e", "ε": "e", "һ": "h", "н": "h", "і": "i", "ι": "i",
  "ӏ": "l", "ј": "j", "κ": "k", "к": "k", "м": "m", "ո": "n", "ο": "o",
  "о": "o", "р": "p", "ρ": "p", "ѕ": "s", "т": "t", "τ": "t", "υ": "u",
  "ν": "v", "ѵ": "v", "ԝ": "w", "х": "x", "χ": "x", "у": "y", "ү": "y",
  // Dotless i, script g, and the Latin small capitals ᴀ ʙ ᴄ ᴅ ᴇ ꜰ ɢ ʜ ɪ ᴊ ᴋ ʟ ᴍ ɴ ᴏ ᴘ ʀ ꜱ ᴛ ᴜ ᴠ ᴡ ʏ ᴢ.
  "\u0131": "i", "\u0261": "g",
  "\u1D00": "a", "\u0299": "b", "\u1D04": "c", "\u1D05": "d", "\u1D07": "e", "\uA730": "f",
  "\u0262": "g", "\u029C": "h", "\u026A": "i", "\u1D0A": "j", "\u1D0B": "k", "\u029F": "l",
  "\u1D0D": "m", "\u0274": "n", "\u1D0F": "o", "\u1D18": "p", "\u0280": "r", "\uA731": "s",
  "\u1D1B": "t", "\u1D1C": "u", "\u1D20": "v", "\u1D21": "w", "\u028F": "y", "\u1D22": "z",
};

/** Capital look-alikes, matched before lowercasing. */
const CAPITAL_CONFUSABLES: Record<string, string> = {
  // Greek Η Μ Ν Υ Ζ, whose lowercase forms η μ ν υ ζ no longer look like H M N Y Z.
  "\u0397": "h", "\u039C": "m", "\u039D": "n", "\u03A5": "y", "\u0396": "z",
  // Cherokee capitals.
  "\u13A0": "d", "\u13A1": "r", "\u13A2": "t", "\u13A4": "o", "\u13A5": "i", "\u13A9": "y",
  "\u13AA": "a", "\u13AB": "j", "\u13AC": "e", "\u13B3": "w", "\u13B7": "m", "\u13BB": "h",
  "\u13BD": "y", "\u13BE": "o", "\u13BF": "t", "\u13C0": "g", "\u13C2": "h", "\u13C3": "z",
  "\u13CC": "u", "\u13CF": "b", "\u13D2": "r", "\u13D4": "w", "\u13D5": "s", "\u13D9": "v",
  "\u13DA": "s", "\u13DE": "l", "\u13DF": "c", "\u13E2": "p", "\u13E6": "k", "\u13E7": "d",
  "\u13EB": "o", "\u13F2": "h", "\u13F3": "g", "\u13F4": "b",
  // Lisu, a caseless script drawn as Latin capitals. ꓲ is the capital-I stroke
  // (the data lists it as l), so it folds to i like a Latin I does.
  "\uA4EE": "a", "\uA4D0": "b", "\uA4DA": "c", "\uA4D2": "d", "\uA4D3": "d", "\uA4F0": "e",
  "\uA4DD": "f", "\uA4D6": "g", "\uA4E7": "h", "\uA4F2": "i", "\uA4D9": "j", "\uA4D7": "k",
  "\uA4E1": "l", "\uA4DF": "m", "\uA4E0": "n", "\uA4F3": "o", "\uA4D1": "p", "\uA4E3": "r",
  "\uA4E2": "s", "\uA4D4": "t", "\uA4F4": "u", "\uA4E6": "v", "\uA4EA": "w", "\uA4EB": "x",
  "\uA4EC": "y", "\uA4DC": "z",
};

/** Cherokee small letters are small capitals of the capitals' shapes. */
const CHEROKEE_SMALL = /[\u13F8-\u13FD\uAB70-\uABBF]/g;
const NON_ASCII = /[^\x00-\x7f]/gu;

export function canonicalName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .replace(CHEROKEE_SMALL, (letter) => letter.toUpperCase())
    .replace(NON_ASCII, (letter) => CAPITAL_CONFUSABLES[letter] ?? letter)
    .toLowerCase()
    .replace(NON_ASCII, (letter) => CONFUSABLES[letter] ?? letter);
}
