import { env } from "@/lib/env";

const BASE_URL = env.GALASCOPE_API_URL;
const SCHEMA_HEADERS = {
  "Accept-Profile": "galascope",
  "Range-Unit": "items",
} as const;

const DEFAULT_RANGE = "0-99";

type RequestInitWithRange = RequestInit & {
  range?: string;
};

async function fetchWithRetry(
  url: string,
  options: RequestInitWithRange = {},
  maxRetries = 3
): Promise<Response> {
  const { range = DEFAULT_RANGE, ...init } = options;
  const headers = new Headers(init.headers);
  headers.set("Accept-Profile", "galascope");
  headers.set("Range-Unit", "items");
  headers.set("Range", range);

  let lastError: Error | null = null;
  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await fetch(url, { ...init, headers });
      if (res.ok || res.status === 416) return res;
      if (res.status >= 500 && i < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
        continue;
      }
      return res;
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      if (i < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }
  }
  throw lastError ?? new Error("fetch failed");
}

/** GET table with optional query params and pagination */
export async function getTable<T = unknown>(
  table: string,
  params: Record<string, string> = {},
  range = DEFAULT_RANGE
): Promise<T[]> {
  const search = new URLSearchParams(params);
  const url = `${BASE_URL}/${table}${search.toString() ? `?${search}` : ""}`;
  const res = await fetchWithRetry(url, { range });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Galascope ${table}: ${res.status} ${text}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

/** GET single item by key (e.g. pool_name=eq.xxx) */
export async function getOne<T = unknown>(
  table: string,
  keyColumn: string,
  keyValue: string,
  params: Record<string, string> = {}
): Promise<T | null> {
  const query = new URLSearchParams(params);
  query.set(keyColumn, `eq.${encodeURIComponent(keyValue)}`);
  const url = `${BASE_URL}/${table}?${query}`;
  const res = await fetchWithRetry(url, { range: "0-0" });
  if (!res.ok) throw new Error(`Galascope ${table} getOne: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) && data.length > 0 ? data[0] : null;
}

/** RPC call (PostgREST uses arg_ prefix for params). */
export async function rpc<T = unknown>(
  name: string,
  params: Record<string, string | number | undefined> = {},
  range = "0-99"
): Promise<T> {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) search.set(`arg_${k}`, String(v));
  }
  const url = `${BASE_URL}/rpc/${name}?${search}`;
  const res = await fetchWithRetry(url, { range });
  if (!res.ok) throw new Error(`Galascope RPC ${name}: ${res.status}`);
  return res.json();
}

export const galascope = {
  getTable,
  getOne,
  rpc,
  baseUrl: BASE_URL,
};
