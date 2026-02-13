import { NextRequest } from "next/server";
import { galascope } from "@/lib/data/galascope";

/** Batch fetch 24h price changes using website_token_price_current_dispatcher.
 *  Query: ?ids=GALA/Unit/none/none,GUSDT/Unit/none/none
 *  Returns: { "GALA/Unit/none/none": -2.5, "GUSDT/Unit/none/none": 0.0, ... }
 */
export async function GET(request: NextRequest) {
  try {
    const idsParam = request.nextUrl.searchParams.get("ids");
    if (!idsParam) return Response.json({});

    const ids = idsParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 80);
    if (ids.length === 0) return Response.json({});

    const out: Record<string, number> = {};

    try {
      const payload = `{${ids.join(",")}}`;
      const data = await galascope.rpc<unknown[]>(
        "website_token_price_current_dispatcher",
        { payload },
        `0-${ids.length - 1}`
      );
      if (Array.isArray(data)) {
        for (const row of data) {
          const r = row as Record<string, unknown>;
          const assetId =
            typeof r.asset_id === "string"
              ? r.asset_id
              : typeof r.token === "string"
                ? r.token
                : null;
          const change =
            typeof r.change_24h_pct === "number"
              ? r.change_24h_pct
              : typeof r.change_24h_pct === "string"
                ? parseFloat(r.change_24h_pct)
                : null;
          if (assetId && change !== null && !Number.isNaN(change)) {
            out[assetId] = Math.round(change * 100) / 100;
          }
        }
      }
    } catch (e) {
      console.error("website_token_price_current_dispatcher failed:", e);
      // Return whatever we have (possibly empty)
    }

    return Response.json(out, {
      headers: { "Cache-Control": "public, max-age=120, s-maxage=120" },
    });
  } catch (e) {
    console.error("GET /api/price-changes", e);
    return Response.json({}, { status: 500 });
  }
}
