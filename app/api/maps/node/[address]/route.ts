import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { indexerNodeDetails } from "@/lib/maps/nest-explorer-data";
import {
  mockTokenDetails,
  mockWalletDetails,
  mockWalletGraph,
} from "@/lib/maps/mock-data";
import { resolveMapsSource } from "@/lib/maps/resolve-source";
import type { NestNode } from "@/lib/maps/types";

const addressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    const limited = await enforceRateLimit(request, "maps-node", 60);
    if (limited) return limited;

    const { address: raw } = await params;
    const parsed = addressSchema.safeParse(decodeURIComponent(raw));
    if (!parsed.success) {
      return Response.json({ error: "Invalid address" }, { status: 400 });
    }

    const address = parsed.data;
    const source = resolveMapsSource(request);

    if (source === "indexer") {
      return Response.json(await indexerNodeDetails(address));
    }

    const graph = mockWalletGraph(address);
    const existing = graph.nodes.find(
      (n) => n.address.toLowerCase() === address.toLowerCase(),
    );

    const node: NestNode = existing ?? {
      address,
      category: "unknown",
      labels: ["unknown"],
    };

    const isToken = node.category === "token_contract" || node.labels?.includes("contract");

    if (isToken) {
      return Response.json({ node, token: mockTokenDetails(address) });
    }

    return Response.json({ node, wallet: mockWalletDetails(address) });
  } catch (e) {
    console.error("GET /api/maps/node/[address]", e);
    return apiError(e);
  }
}
