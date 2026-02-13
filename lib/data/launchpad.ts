import { galascope } from "./galascope";
import { launchSchema, type Launch } from "@/lib/types";

/** Check if dim_gc_launchpad exists and has data. */
export async function checkLaunchpadSource(): Promise<{
  available: boolean;
  empty: boolean;
  error?: string;
}> {
  try {
    const raw = await galascope.getTable<unknown>("dim_gc_launchpad", {}, "0-0");
    const list = Array.isArray(raw) ? raw : [];
    return { available: true, empty: list.length === 0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { available: false, empty: true, error: msg };
  }
}

/** Fetch launches from dim_gc_launchpad. Tries multiple ordering strategies. */
export async function fetchLaunches(params: {
  limit?: number;
  order?: string;
} = {}): Promise<Launch[]> {
  const range =
    params.limit != null ? `0-${Math.max(0, params.limit - 1)}` : "0-99";

  // Try different orderings — the table may not have all columns
  const ordersToTry: (string | undefined)[] = [
    params.order,
    "end_date.desc",
    "start_date.desc",
    "updated_at.desc",
    "created_at.desc",
    undefined, // no ordering as last resort
  ].filter((v, i, arr) => arr.indexOf(v) === i); // dedupe

  for (const order of ordersToTry) {
    try {
      const search: Record<string, string> = {};
      if (order) search.order = order;
      const raw = await galascope.getTable<unknown>(
        "dim_gc_launchpad",
        search,
        range
      );
      if (!Array.isArray(raw)) return [];
      const out: Launch[] = [];
      for (const item of raw) {
        const r = launchSchema.safeParse(item);
        if (r.success) out.push(r.data);
      }
      return out;
    } catch {
      // Try next ordering
    }
  }
  return [];
}
