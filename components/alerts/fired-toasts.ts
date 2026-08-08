"use client";

/**
 * Live delivery — the toast v1 popped the instant an alert fired.
 *
 * Evaluation now happens on the server, so an open tab learns about a fire from
 * exactly one signal: the bell's unread count going UP (lib/alerts/unread →
 * subscribeAlertsFired, ~20s poll). On that signal we read the newest rows the
 * rise accounts for and speak them in the v1 toast's shape — mono micro-label
 * "Alert fired", the pair and its condition, then the observed number on the
 * mono value line.
 *
 * Two things keep it honest:
 *  - the count's FIRST reading for a wallet is a baseline, never an event, so
 *    opening the app with waiting alerts toasts nothing (unread.ts owns that);
 *  - every toasted id is remembered for the tab's life, so an overlapping poll
 *    and a page-open refetch can never say the same fire twice.
 *
 * The name is the fire's OWN copy of the rule label (payload.label) or a
 * shortened address — the bell has no pools cache and must not grow one.
 */

import { toast } from "@/components/ui/Toaster";
import { fetchAlertInbox, readAlertsSessionToken } from "@/lib/alerts/client";
import {
  alertTargetName,
  alertValueText,
  describeAlertCondition,
  toFiredView,
  type FiredAlertView,
} from "@/lib/alerts/display";
import type { AlertsFiredEvent } from "@/lib/alerts/unread";
import type { ToastInput } from "@/components/ui/Toaster";

/** Never shout: the Toaster stacks 3, so more than 3 at once is noise. */
export const MAX_FIRED_TOASTS = 3;

/** Ids already announced in this tab — a fire is news exactly once. */
const announced = new Set<number>();
/** Insertion-ordered, so a tab left open for a week drops its oldest memories. */
const ANNOUNCED_CAP = 200;

function remember(id: number): void {
  announced.add(id);
  while (announced.size > ANNOUNCED_CAP) {
    const oldest = announced.values().next();
    if (oldest.done) break;
    announced.delete(oldest.value);
  }
}

/** Test seam: forget what this tab has announced. */
export function resetAnnouncedFires(): void {
  announced.clear();
}

/**
 * One fired row as a toast (v1's copy). The value line says "at", not "now" —
 * the fire is up to a poll old, and the Fired row it will sit beside says the
 * same thing.
 */
export function firedAlertToast(view: FiredAlertView): ToastInput {
  const name = alertTargetName(view.label, view.target);
  const value =
    view.kind != null && view.value != null
      ? `at ${alertValueText(view.kind, view.value)}`
      : undefined;
  return {
    kind: "info",
    label: "Alert fired",
    message: `${name} — ${describeAlertCondition(view)}`,
    ...(value !== undefined ? { value } : {}),
  };
}

/**
 * Announce the fires behind one unread rise. Never throws: a failed read means
 * the bell's count is the whole story until the page is opened, which is the
 * same thing that happens with the tab closed.
 */
export async function announceFiredAlerts(event: AlertsFiredEvent): Promise<void> {
  const token = readAlertsSessionToken(event.address);
  if (!token) return;
  const rise = Math.max(1, event.next - event.previous);
  const limit = Math.min(rise, MAX_FIRED_TOASTS);

  let views: FiredAlertView[];
  try {
    const page = await fetchAlertInbox(token, { limit });
    views = page.notifications.map(toFiredView);
  } catch {
    return;
  }

  // Newest first on the wire; toast oldest first so the newest lands closest
  // to the corner, the way the Toaster stacks.
  const fresh = views.filter((view) => !announced.has(view.id)).reverse();
  for (const view of fresh) {
    remember(view.id);
    toast(firedAlertToast(view));
  }
}
