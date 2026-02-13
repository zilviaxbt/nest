import { galascope } from "@/lib/data/galascope";

type LaunchpadEntry = {
  selling_token_collection: string;
  selling_token_category: string;
  selling_token_type: string;
  selling_token_additional_key: string;
  sale_status: string;
};

/** Returns a map of asset_id -> sale_status for all launchpad tokens.
 *  e.g. { "Token/Unit/DKP/eth:...": "Finished", "Token/Unit/PIGGY/eth:...": "Ongoing" }
 */
export async function GET() {
  try {
    const raw = await galascope.getTable<LaunchpadEntry>("dim_gc_launchpad", {
      select: "selling_token_collection,selling_token_category,selling_token_type,selling_token_additional_key,sale_status",
    }, "0-199");

    const result: Record<string, string> = {};
    for (const entry of raw) {
      // Construct asset_id: "Token/Unit/TYPE/additional_key"
      const assetId = [
        entry.selling_token_collection,
        entry.selling_token_category,
        entry.selling_token_type,
        entry.selling_token_additional_key,
      ].join("/");
      result[assetId] = entry.sale_status;
    }

    return Response.json(result, {
      headers: { "Cache-Control": "public, max-age=300, s-maxage=300" },
    });
  } catch (e) {
    console.error("GET /api/launchpad-status", e);
    return Response.json({}, { status: 500 });
  }
}
