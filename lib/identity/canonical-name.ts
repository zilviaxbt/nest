/** Compatibility forms and common Latin-lookalike letters share an identity key.
 * Other scripts remain valid display text; this is not an ASCII-name validator.
 */
const CONFUSABLES: Record<string, string> = {
  "а": "a", "ɑ": "a", "α": "a", "в": "b", "β": "b", "с": "c", "ϲ": "c",
  "ԁ": "d", "е": "e", "ε": "e", "һ": "h", "н": "h", "і": "i", "ι": "i",
  "ӏ": "l", "ј": "j", "κ": "k", "к": "k", "м": "m", "ո": "n", "ο": "o",
  "о": "o", "р": "p", "ρ": "p", "ѕ": "s", "т": "t", "τ": "t", "υ": "u",
  "ν": "v", "ѵ": "v", "ԝ": "w", "х": "x", "χ": "x", "у": "y", "ү": "y",
};

export function canonicalName(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x00-\x7f]/gu, (letter) => CONFUSABLES[letter] ?? letter);
}
