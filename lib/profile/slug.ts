/**
 * Display-name → vanity slug derivation. The slug is the case-insensitive
 * uniqueness key for display names AND the /u/<slug> URL segment, so the two
 * can never disagree.
 *
 * Safe for client + server (pure string code, no Node/Redis imports).
 */

/**
 * Format characters (ZWJ/ZWNJ etc.) render as nothing, so they must not make
 * "Moon‍Walker" a different identity than "MoonWalker". Validation keeps
 * them in the *display* name (emoji sequences need them); the slug drops them.
 */
const FORMAT_CHARS = /\p{Cf}/gu;

/**
 * Derive the uniqueness/vanity slug for a display name:
 * lowercased, whitespace runs → single hyphen, everything outside [a-z0-9-]
 * stripped. Hyphen runs are then collapsed and edge hyphens trimmed so
 * "Moon  Walker", "moon-walker" and "Moon - Walker" cannot coexist as three
 * near-identical vanity URLs — stricter collisions are safer for identity.
 *
 * Names that survive validation but slug to "" (all-emoji, non-Latin scripts)
 * are valid display names that simply have no vanity URL — callers treat ""
 * as non-addressable and skip uniqueness for it.
 */
export function profileSlug(displayName: string): string {
  const derive = (name: string) => name.toLowerCase().replace(FORMAT_CHARS, "")
    .replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  const legacy = derive(displayName);
  // Keep every existing nonempty vanity key stable. A name written wholly in
  // compatibility forms of Latin letters (fullwidth, mathematical bold or
  // monospace, circled) previously had no key; new claims now participate in
  // uniqueness under the name they read as.
  return legacy || derive(displayName.normalize("NFKC"));
}
