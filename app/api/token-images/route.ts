import { NextRequest } from "next/server";
import { galascope } from "@/lib/data/galascope";

type TokenInfo = { image: string | null; price_usd: number | null };

/** Batch fetch token info (image + price) by asset_id list.
 *  Query: ?ids=GALA/Unit/none/none,GUSDT/Unit/none/none
 *  Returns: { "GALA/Unit/none/none": { image: "https://...", price_usd: 0.0039 }, ... }
 */
export async function GET(request: NextRequest) {
  try {
    const idsParam = request.nextUrl.searchParams.get("ids");
    if (!idsParam) {
      return Response.json({});
    }
    const ids = idsParam.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 60);
    if (ids.length === 0) return Response.json({});

    // galascope.rpc() auto-prefixes keys with "arg_", so pass "payload" not "arg_payload"
    const result: Record<string, TokenInfo> = {};
    try {
      const payload = `{${ids.join(",")}}`;
      const data = await galascope.rpc<unknown[]>("website_asset_dispatcher", {
        payload,
      }, `0-${ids.length - 1}`);
      if (Array.isArray(data)) {
        for (const row of data) {
          const r = row as Record<string, unknown>;
          const assetId = typeof r.asset_id === "string" ? r.asset_id : null;
          const image = typeof r.image_url === "string" ? r.image_url
            : typeof r.asset_image === "string" ? r.asset_image
            : null;
          const price = typeof r.price_usd === "number" ? r.price_usd : null;
          if (assetId) result[assetId] = { image, price_usd: price };
        }
      }
    } catch {
      // fallback: query dim_asset directly
      try {
        for (const id of ids.slice(0, 20)) {
          const rows = await galascope.getTable<unknown>("dim_asset", {
            asset_id: `eq.${id}`,
            select: "asset_id,asset_image",
          }, "0-0");
          if (Array.isArray(rows) && rows[0]) {
            const r = rows[0] as Record<string, unknown>;
            const image = typeof r.asset_image === "string" ? r.asset_image : null;
            result[id] = { image, price_usd: null };
          }
        }
      } catch {
        // ignore
      }
    }

    return Response.json(result, {
      headers: { "Cache-Control": "public, max-age=60, s-maxage=60" },
    });
  } catch (e) {
    console.error("GET /api/token-images", e);
    return Response.json({}, { status: 500 });
  }
}
