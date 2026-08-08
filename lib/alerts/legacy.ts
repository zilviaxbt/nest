/**
 * One-time cleanup after the client-side Alerts Center v1.
 *
 * v1 kept the whole alert book in localStorage under "nest-alerts-v1" and
 * evaluated it in the browser. The book now lives on the server (rules are
 * wallet-scoped rows; the engine runs with the tab closed), so that key is dead
 * weight in every browser that used v1 — and dead weight that still LOOKS like
 * alert state to anyone reading their own storage.
 *
 * Removing it is not a migration: v1 was not wallet-scoped, so there is nothing
 * in it that could be attributed to an owner and re-created server-side (spec
 * §1, "clean cut, no migration"). The one honest action is to drop it.
 *
 * Safe to call from anywhere, any number of times: it does its work once per
 * page load and never throws (private mode / disabled storage read as "nothing
 * to do").
 */

export const LEGACY_ALERTS_STORAGE_KEY = "nest-alerts-v1";

let purged = false;

/** Test seam: forget that this page already ran the cleanup. */
export function resetLegacyAlertsPurge(): void {
  purged = false;
}

/** Drop the retired v1 alert book if this browser still carries one. */
export function purgeLegacyAlertsStorage(): void {
  if (purged || typeof window === "undefined") return;
  purged = true;
  try {
    if (window.localStorage.getItem(LEGACY_ALERTS_STORAGE_KEY) !== null) {
      window.localStorage.removeItem(LEGACY_ALERTS_STORAGE_KEY);
    }
  } catch {
    /* private mode / quota — an orphaned key is not worth a crash */
  }
}
