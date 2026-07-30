import { NextRequest } from "next/server";
import { z } from "zod";
import { env } from "@/lib/env";
import { apiError } from "@/lib/api-error";
import { publicCache } from "@/lib/http/cache-headers";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { fetchUpstream } from "@/lib/http/fetch-upstream";
import { nestApiHeaders } from "@/lib/http/nest-api";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});

export type TokenHolder = {
  address: string;
  balance: number;
  percentage: number | null;
  is_contract: boolean;
};

// Nest entity types that represent EOAs / unknowns (everything else is a contract:
// LIQUIDITY_POOL, TOKEN, CONTRACT, EXCHANGE, ROUTER, …).
const NON_CONTRACT_ENTITY = new Set(["WALLET", "EOA", "UNKNOWN"]);

type NestHoldersResponse = {
  holders?: Array<{
    address: string;
    balance: string; // raw integer amount (rounded), as a string
    share: number | null; // percentage 0..100
    entity?: { entityType?: string; displayName?: string | null };
  }>;
  holderCount?: number;
  totalSupply?: string | null;
  decimals?: number | null;
};

/**
 * Top holders for the product token/pair pages. Sourced from the Nest backend's
 * own indexed + materialized holder balances (fast `token_balances` lookup),
 * replacing the previous external Blockscout dependency. The response shape is
 * kept identical to what the UI (`ChartInsightsPanel`, pair "Top Holders" tab)
 * already consumes.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ assetId: string }> }
) {
  try {
    const limited = await enforceRateLimit(request, "token-holders", 60);
    if (limited) return limited;

    const { assetId: rawId } = await context.params;
    const tokenAddress = decodeURIComponent(rawId).trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(tokenAddress)) {
      return Response.json({ error: "Invalid token address" }, { status: 400 });
    }

    const { searchParams } = request.nextUrl;
    const parsed = querySchema.safeParse({
      limit: searchParams.get("limit") ?? undefined,
    });
    const limit = parsed.success ? parsed.data.limit : 50;

    const url = `${env.NEST_API_URL}/explorer/tokens/${encodeURIComponent(
      tokenAddress
    )}/holders?limit=${limit}`;

    const res = await fetchUpstream(url, {
      headers: { Accept: "application/json", ...nestApiHeaders() },
      timeoutMs: 15_000,
      next: { revalidate: 30 },
    });

    if (!res.ok) {
      console.warn(`[holders] Nest ${res.status} for ${tokenAddress}`);
      return Response.json({
        holders: [] as TokenHolder[],
        total_supply: null,
        decimals: null,
        holder_count: null,
        token_address: tokenAddress,
      });
    }

    const data = (await res.json()) as NestHoldersResponse;

    const decimals = data.decimals != null ? Number(data.decimals) : 18;
    const safeDecimals = Number.isFinite(decimals) ? decimals : 18;
    const divisor = 10 ** safeDecimals;

    const holders: TokenHolder[] = (data.holders ?? [])
      .map((h) => {
        let balance = 0;
        try {
          balance = Number(BigInt(h.balance)) / divisor;
        } catch {
          balance = Number(h.balance) / divisor || 0;
        }
        const entityType = (h.entity?.entityType ?? "UNKNOWN").toUpperCase();
        return {
          address: h.address,
          balance,
          percentage: h.share ?? null,
          is_contract: !NON_CONTRACT_ENTITY.has(entityType),
        };
      })
      .filter((h) => h.address);

    let totalSupply: number | null = null;
    if (data.totalSupply) {
      try {
        totalSupply = Number(BigInt(data.totalSupply)) / divisor;
      } catch {
        totalSupply = null;
      }
    }

    return Response.json(
      {
        holders,
        total_supply: Number.isFinite(totalSupply as number) ? totalSupply : null,
        decimals: Number.isFinite(safeDecimals) ? safeDecimals : null,
        holder_count: data.holderCount ?? null,
        token_address: tokenAddress,
      },
      { headers: publicCache(30, 60) },
    );
  } catch (e) {
    console.error("GET /api/token/[assetId]/holders", e);
    return apiError(e);
  }
}
