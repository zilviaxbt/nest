import { NextRequest } from "next/server";
import { galascope } from "@/lib/data/galascope";

const BRIDGE_TYPES = [
  "GalaChainToken:BridgeTokenOut",
  "GalaChainToken:BatchBridgeTokenIn",
];

const SELECT_COLS = [
  "block_number",
  "tx_number",
  "tx_in_block",
  "op_index",
  "created_at",
  "creator",
  "sender",
  "recipient",
  "tx_type",
  "tx_subtype",
  "quantity",
  "asset_collection",
  "asset_category",
  "asset_type",
  "asset_rarity",
  "asset_id",
  "asset_address",
  "usd_volume",
  "tx_validation_enum",
].join(",");

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const limit = Math.min(Number(searchParams.get("limit")) || 50, 200);

  try {
    // Query vfact_gc_transactions filtering for bridge tx types
    const typeFilter = `in.(${BRIDGE_TYPES.join(",")})`;

    const data = await galascope.getTable(
      "vfact_gc_transactions",
      {
        select: SELECT_COLS,
        tx_type: typeFilter,
        tx_validation_enum: "eq.VALID",
        order: "created_at.desc",
      },
      `0-${limit - 1}`
    );

    return Response.json(data, {
      headers: { "Cache-Control": "public, max-age=15, s-maxage=15" },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    return Response.json({ error: msg }, { status: 500 });
  }
}
