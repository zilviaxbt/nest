/**
 * Clipboard that works everywhere Nest actually runs.
 *
 * `navigator.clipboard` exists ONLY in secure contexts (https / localhost).
 * The dev box is served over plain http on a WireGuard IP — an insecure
 * origin where the API is literally `undefined`, which silently killed every
 * copy button the day we migrated off localhost (owner report 2026-08-22).
 *
 * This helper tries the modern API first and falls back to the legacy
 * hidden-textarea + execCommand path, which insecure origins still support.
 * Never throws; returns whether a copy plausibly happened.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or transient failure — try the legacy path.
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
