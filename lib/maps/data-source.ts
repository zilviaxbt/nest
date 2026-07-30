import type { MapsDataSource } from "./types";

/** localStorage key — dev only, remove before production. */
export const MAPS_SOURCE_STORAGE_KEY = "nest-maps-data-source";

export const MAPS_SOURCE_PARAM = "source";

export function isMapsDevSourcesEnabled(): boolean {
  return process.env.NODE_ENV !== "production";
}

export function defaultMapsSource(): MapsDataSource {
  // Nest Maps runs on our own indexed backend (`/explorer/*`) by default. The
  // "mock" source remains available only via the dev-only source toggle.
  return "indexer";
}

export function parseMapsSource(value: string | null | undefined): MapsDataSource {
  // Explicit mock is allowed only outside production (dev source toggle).
  if (value === "mock" && process.env.NODE_ENV !== "production") return "mock";
  // Absent / "indexer" / anything else → real indexed data.
  return "indexer";
}

export function readStoredMapsSource(): MapsDataSource {
  if (typeof window === "undefined") return defaultMapsSource();
  try {
    return parseMapsSource(localStorage.getItem(MAPS_SOURCE_STORAGE_KEY));
  } catch {
    return defaultMapsSource();
  }
}

export function writeStoredMapsSource(source: MapsDataSource): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(MAPS_SOURCE_STORAGE_KEY, source);
  } catch {
    /* ignore quota errors */
  }
}

export function appendSourceParam(url: string, source: MapsDataSource): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${MAPS_SOURCE_PARAM}=${source}`;
}
