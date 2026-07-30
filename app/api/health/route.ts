import { getServices } from "@/blockchain";
import { env } from "@/lib/env";

export async function GET(request: Request) {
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
      result = {
        ok: false,
        chain: config.key,
        chainId: config.chainId,
        rpcConfigured: true,
        error: e instanceof Error ? e.message : "Cannot reach RPC",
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
<p>Chain: <code>${result.chain}</code> (id ${result.chainId})</p>
<p>RPC configured: <code>${result.rpcConfigured}</code></p>
${result.latestBlock != null ? `<p>Latest block: <code>${result.latestBlock}</code></p>` : ""}
${result.error ? `<p>Error: ${result.error}</p>` : ""}
<p>Active chain: <code>${env.ACTIVE_CHAIN}</code></p>
</body></html>`;
    return new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  return Response.json(result);
}
