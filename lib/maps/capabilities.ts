/** All-time aggregates cannot be relabeled as a short historical window. */
export function mapsTimeRangeError(timeRange: string | null | undefined): string | null {
  return timeRange != null && timeRange !== "all"
    ? "Maps supports all-time relationship history. Choose timeRange=all."
    : null;
}
