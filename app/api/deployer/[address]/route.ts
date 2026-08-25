import { NextRequest } from "next/server";
import { apiError } from "@/lib/api-error";
import { env } from "@/lib/env";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { nestApiHeaders } from "@/lib/http/nest-api";
import { getOrSet } from "@/lib/indexer/cache";
import { publicCache } from "@/lib/http/cache-headers";

/**
 * BFF for the deployer dossier — a thin cached proxy (the DTO is composed and
 * criteria-stamped server-side; nothing here reinterprets it).
 */

const ADDR_RE = /^0x[a-fA-F0-9]{40}$/;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  const { address } = await params;
  if (!ADDR_RE.test(address)) return apiError("invalid deployer address", 400);
  const limited = await enforceRateLimit(request, "deployer-dossier", 60);
  if (limited) return limited;

  const a = address.toLowerCase();
  try {
    const result = await getOrSet(
      `deployer:dossier:${a}`,
      async () => {
        const res = await fetch(`${env.NEST_API_URL}/deployers/${a}`, {
          headers: nestApiHeaders(),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 404) return { notFound: true as const };
        if (!res.ok) throw new Error(`upstream ${res.status}`);
        return { payload: (await res.json()) as unknown };
      },
      60_000,
    );
    if ("notFound" in result) return apiError("no launches by this deployer", 404);
    return Response.json(result.payload, { headers: publicCache(60, 120) });
  } catch (e) {
    console.error("GET /api/deployer", e);
    return apiError("deployer record unavailable", 502);
  }
}
