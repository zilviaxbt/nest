import { galascope } from "./galascope";
import { tokenSchema, type Token } from "@/lib/types";

function zArrayParse<T>(arr: unknown, schema: { safeParse: (u: unknown) => { success: boolean; data: T } }): T[] {
  if (!Array.isArray(arr)) return [];
  const out: T[] = [];
  for (const item of arr) {
    const r = schema.safeParse(item);
    if (r.success) out.push(r.data);
  }
  return out;
}

/** Fetch asset metadata by asset_id list via RPC */
export async function fetchAssetsByAssetIds(
  assetIds: string[]
): Promise<unknown[]> {
  if (assetIds.length === 0) return [];
  const payload = `{${assetIds.map((id) => id.replace(/\//g, "/")).join(",")}}`;
  const data = await galascope.rpc<unknown[]>("website_asset_dispatcher", {
    arg_payload: payload,
  });
  return Array.isArray(data) ? data : [];
}

/** Get single asset from dim_asset by asset_id */
export async function fetchAssetById(assetId: string): Promise<Token | null> {
  const encoded = encodeURIComponent(assetId);
  const raw = await galascope.getTable<unknown>("dim_asset", {
    asset_id: `eq.${encoded}`,
  }, "0-0");
  const item = Array.isArray(raw) && raw[0] ? raw[0] : null;
  if (!item) return null;
  const parsed = tokenSchema.safeParse(item);
  return parsed.success ? parsed.data : null;
}
