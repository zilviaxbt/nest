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
 *  2. Drop every combining mark, format character and other default-ignorable
 *     code point. None of them renders as a letter, and a Hangul filler is
 *     an invisible LETTER that would otherwise count as one in step 5.
 *  3. Fold capitals whose lowercase form stops looking Latin BEFORE lowercasing:
 *     Greek Ν reads as N but ν as v, and Cherokee Ꭺ reads as A but lowercases
 *     to a letter no table knows.
 *  4. Lowercase, then fold the small look-alikes.
 *  5. Steps 3 and 4 decide word by word, a word being a run of letters. A word
 *     with a Latin letter in it is always folded: look-alikes mixed into Latin
 *     text are the impersonation. A word with no Latin letter is folded only
 *     when every one of its letters folds, as in "ВОТ" or "ΒΟΤ", which read as
 *     BOT. Otherwise it is a genuine word in its own script ("Новотный",
 *     "Βοτανικός") and is kept as written, so a few of its letters that happen
 *     to fold ("вот") cannot spell a reserved word.
 *
 * Tables never close the space; a UTS #39 skeleton or a mixed-script rule
 * would. They cover the scripts that are cheapest to abuse. The Cherokee, Lisu,
 * Armenian and Coptic rows are the entries of Unicode's confusables.txt (18.0)
 * that land on a Latin letter once marks are dropped, or on a letter these
 * tables already fold (a Latin small capital, Greek χ).
 */

/** Small look-alikes, matched after lowercasing. */
const CONFUSABLES: Record<string, string> = {
  "а": "a", "ɑ": "a", "α": "a", "в": "b", "β": "b", "с": "c", "ϲ": "c",
  "ԁ": "d", "е": "e", "ε": "e", "һ": "h", "н": "h", "і": "i", "ι": "i",
  "ӏ": "l", "ј": "j", "κ": "k", "к": "k", "м": "m", "ո": "n", "ο": "o",
  "о": "o", "р": "p", "ρ": "p", "ѕ": "s", "т": "t", "τ": "t", "υ": "u",
  "ν": "v", "ѵ": "v", "ԝ": "w", "х": "x", "χ": "x", "у": "y", "ү": "y",
  // Cyrillic г, which reads as r, and Latin ɩ (iota), which reads as i.
  "\u0433": "r", "\u0269": "i",
  // Dotless i, script g, and the Latin small capitals ᴀ ʙ ᴄ ᴅ ᴇ ꜰ ɢ ʜ ɪ ᴊ ᴋ ʟ ᴍ ɴ ᴏ ᴘ ʀ ꜱ ᴛ ᴜ ᴠ ᴡ ʏ ᴢ.
  "\u0131": "i", "\u0261": "g",
  "\u1D00": "a", "\u0299": "b", "\u1D04": "c", "\u1D05": "d", "\u1D07": "e", "\uA730": "f",
  "\u0262": "g", "\u029C": "h", "\u026A": "i", "\u1D0A": "j", "\u1D0B": "k", "\u029F": "l",
  "\u1D0D": "m", "\u0274": "n", "\u1D0F": "o", "\u1D18": "p", "\u0280": "r", "\uA731": "s",
  "\u1D1B": "t", "\u1D1C": "u", "\u1D20": "v", "\u1D21": "w", "\u028F": "y", "\u1D22": "z",
  // Armenian ա գ զ հ ղ յ ռ ս ց ւ ք օ (ո is above) and Coptic ϭ ⲃ ⲅ ⲍ ⲏ ⲑ ⲓ ⲛ ⲟ ⲣ ⲥ ⲧ ⲩ ⲭ ⲽ ⳏ ⳑ.
  // Their capitals fold through these lowercase forms unless the capital table
  // lists them. So Coptic Ⲓ, which the data reads as l, folds to i, as a Latin I does.
  "\u0561": "w", "\u0563": "q", "\u0566": "q", "\u0570": "h", "\u0572": "n", "\u0575": "j",
  "\u057C": "n", "\u057D": "u", "\u0581": "g", "\u0582": "i", "\u0584": "f", "\u0585": "o",
  "\u03ED": "o", "\u2C83": "b", "\u2C85": "r", "\u2C8D": "z", "\u2C8F": "h", "\u2C91": "o",
  "\u2C93": "i", "\u2C9B": "n", "\u2C9F": "o", "\u2CA3": "p", "\u2CA5": "c", "\u2CA7": "t",
  "\u2CA9": "y", "\u2CAD": "x", "\u2CBD": "w", "\u2CCF": "p", "\u2CD1": "l",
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
  // Armenian Տ and Coptic Ⲕ Ⲙ, whose lowercase forms are not look-alikes.
  "\u054F": "s", "\u2C94": "k", "\u2C98": "m",
};

/** Cherokee small letters are small capitals of the capitals' shapes. */
const CHEROKEE_SMALL = /[\u13F8-\u13FD\uAB70-\uABBF]/g;
const NON_ASCII = /[^\x00-\x7f]/gu;
/** Step 2: nothing here renders as a letter. */
const INVISIBLE = /[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Step 5: words are runs of letters, so spaces, digits and punctuation separate them. */
const WORD = /\p{L}+/gu;
const LATIN = /\p{Script=Latin}/u;
const ALL_FOLDED = /^[a-z]+$/;

function foldLetters(word: string): string {
  return word
    .replace(CHEROKEE_SMALL, (letter) => letter.toUpperCase())
    .replace(NON_ASCII, (letter) => CAPITAL_CONFUSABLES[letter] ?? letter)
    .toLowerCase()
    .replace(NON_ASCII, (letter) => CONFUSABLES[letter] ?? letter);
}

export function canonicalName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(INVISIBLE, "")
    .replace(WORD, (word) => {
      const folded = foldLetters(word);
      return LATIN.test(word) || ALL_FOLDED.test(folded) ? folded : word.toLowerCase();
    });
}
