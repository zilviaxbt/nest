import { NextRequest } from "next/server";
import { z } from "zod";
import { fetchSwaps } from "@/lib/data/trades";
import { tradeListSchema } from "@/lib/types";

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(100).optional(),
});

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl;
    const limit = searchParams.get("limit");
    const parsed = querySchema.safeParse({ limit: limit ?? undefined });
    const params = parsed.success ? parsed.data : {};
    const trades = await fetchSwaps({
      order: "block_number.desc,tx_in_block.desc,op_index.asc",
      limit: params.limit ?? 50,
    });
    const out = tradeListSchema.safeParse(trades);
    return Response.json(out.success ? out.data : []);
  } catch (e) {
    console.error("GET /api/trades", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}
