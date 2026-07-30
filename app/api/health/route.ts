import { NextRequest } from "next/server";
import { getServices } from "@/blockchain";
import { apiError } from "@/lib/api-error";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { env } from "@/lib/env";

/** Escape interpolations for the hand-built HTML view (the only one in the app). */
function escapeHtml(value: string | number | boolean): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function GET(request: NextRequest) {
  try {
    // Generous: load balancers and uptime probes hit this from a single IP.
    const limited = await enforceRateLimit(request, "health", 120);
    if (limited) return limited;

    const { provider } = getServices();
    const config = provider.getConfig();

    let result: {
      ok: boolean;
      chain: string;
      chainId: number;
      rpcConfigured: boolean;
      latestBlock?: number;
      error?: string;
    };

    if (!provider.isConfigured()) {
      result = {
        ok: false,
        chain: config.key,
        chainId: config.chainId,
        rpcConfigured: false,
        error: "RPC_URL is not configured",
      };
    } else {
      try {
        const block = await provider.getLatestBlock();
        result = {
          ok: true,
          chain: config.key,
          chainId: config.chainId,
          rpcConfigured: true,
          latestBlock: block.number,
        };
      } catch (e) {
        // The RPC exception text can carry upstream URLs/keys — log it, don't ship it.
        console.error("GET /api/health rpc probe failed", e);
        result = {
          ok: false,
          chain: config.key,
          chainId: config.chainId,
          rpcConfigured: true,
          error: "Cannot reach RPC",
        };
      }
    }

    const accept = request.headers.get("accept") ?? "";
    if (accept.includes("text/html")) {
      const title = result.ok ? "Nest — Connected" : "Nest — Not connected";
      const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"/><title>${title}</title>
<style>body{font-family:system-ui;background:#0b0e14;color:#e6eaf2;padding:2rem}
code{background:#1a1f2e;padding:0.2rem 0.4rem;border-radius:4px}</style>
</head><body>
<h1>Nest data connection</h1>
<p>Status: <strong>${result.ok ? "OK" : "Error"}</strong></p>
<p>Chain: <code>${escapeHtml(result.chain)}</code> (id ${escapeHtml(result.chainId)})</p>
<p>RPC configured: <code>${escapeHtml(result.rpcConfigured)}</code></p>
${result.latestBlock != null ? `<p>Latest block: <code>${escapeHtml(result.latestBlock)}</code></p>` : ""}
${result.error ? `<p>Error: ${escapeHtml(result.error)}</p>` : ""}
<p>Active chain: <code>${escapeHtml(env.ACTIVE_CHAIN)}</code></p>
</body></html>`;
      return new Response(html, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return Response.json(result);
  } catch (e) {
    console.error("GET /api/health", e);
    return apiError(e);
  }
}
