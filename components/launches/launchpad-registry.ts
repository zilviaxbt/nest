/**
 * Launchpad registry — defensive parsing for GET /api/launchpad-status.
 *
 * Today the proxy returns whatever the indexer exposes (historically a flat
 * Record<string, string> status map). The backend rebuild will serve a
 * per-pad list: { slug, name, kind, status, count24h, countTotal }. This
 * parser accepts every shape it might meet — the new list, a { launchpads:
 * […] } wrapper, a keyed object of pad records, the legacy string map — and
 * normalizes to LaunchpadInfo[], returning [] for anything unrecognizable so
 * consumers always fall back to today's single-pad rendering gracefully.
 *
 * DOM-free and node-testable by design.
 */

import type { Launch } from "@/lib/types";
import { launchPadName, launchSource } from "./launch-helpers";

/** Known pad mechanics; unknown kinds pass through as plain strings. */
export type LaunchpadKind = "instant-pool" | "bonding-curve" | "v4-hooks" | "event-factory";

export interface LaunchpadInfo {
  slug: string;
  name: string;
  kind: string | null;
  status: "active" | "dead";
  count24h: number | null;
  countTotal: number | null;
  url: string | null;
}

/** "moon-pad" / "moon_pad" → "Moon Pad". */
export function prettyPadName(slug: string): string {
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function asFiniteNumber(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function padFromRecord(raw: Record<string, unknown>, fallbackSlug?: string): LaunchpadInfo | null {
  const slug =
    asString(raw.slug) ?? asString(raw.id) ?? asString(raw.source) ?? fallbackSlug ?? null;
  if (!slug) return null;
  const status = asString(raw.status)?.toLowerCase() === "dead" ? "dead" : "active";
  return {
    slug,
    name: asString(raw.name) ?? prettyPadName(slug),
    kind: asString(raw.kind) ?? null,
    status,
    count24h: asFiniteNumber(raw.count24h ?? (raw as { count_24h?: unknown }).count_24h),
    countTotal: asFiniteNumber(
      raw.countTotal ?? (raw as { count_total?: unknown }).count_total ?? raw.total,
    ),
    url: asString(raw.url) ?? asString(raw.launchpadUrl) ?? asString(raw.launchpad_url),
  };
}

export function parseLaunchpadStatus(data: unknown): LaunchpadInfo[] {
  if (data == null || typeof data !== "object") return [];

  // New shape: a per-pad list (optionally under a wrapper key).
  const list = Array.isArray(data)
    ? data
    : Array.isArray((data as { launchpads?: unknown }).launchpads)
      ? ((data as { launchpads: unknown[] }).launchpads)
      : Array.isArray((data as { pads?: unknown }).pads)
        ? ((data as { pads: unknown[] }).pads)
        : null;
  if (list) {
    return list
      .filter((e): e is Record<string, unknown> => e != null && typeof e === "object")
      .map((e) => padFromRecord(e))
      .filter((p): p is LaunchpadInfo => p !== null);
  }

  // Keyed object: { slug: {…pad} } or the legacy { slug: "status" } map.
  const out: LaunchpadInfo[] = [];
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (value != null && typeof value === "object" && !Array.isArray(value)) {
      const pad = padFromRecord(value as Record<string, unknown>, key);
      if (pad) out.push(pad);
    } else if (typeof value === "string") {
      out.push({
        slug: key,
        name: prettyPadName(key),
        kind: null,
        status: value.toLowerCase() === "dead" ? "dead" : "active",
        count24h: null,
        countTotal: null,
        url: null,
      });
    }
  }
  return out;
}

/* ─── Launch ↔ registry joins ─── */

export function padForLaunch(launch: Launch, pads: readonly LaunchpadInfo[]): LaunchpadInfo | null {
  const source = launchSource(launch)?.toLowerCase();
  if (!source) return null;
  return pads.find((p) => p.slug.toLowerCase() === source) ?? null;
}

/** Chip payload for a card/row: registry name + dead flag when the registry
 *  knows the pad, otherwise whatever provenance the launch itself carries. */
export function padChipForLaunch(
  launch: Launch,
  pads?: readonly LaunchpadInfo[],
): { name: string; dead: boolean } | null {
  const match = pads ? padForLaunch(launch, pads) : null;
  if (match) return { name: match.name, dead: match.status === "dead" };
  const name = launchPadName(launch);
  if (name) return { name, dead: false };
  const source = launchSource(launch);
  if (source) return { name: prettyPadName(source), dead: false };
  return null;
}
