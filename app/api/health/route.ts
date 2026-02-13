import { env } from "@/lib/env";
import { NextRequest } from "next/server";

type HealthResult = {
  ok: boolean;
  error?: string;
  detail?: string;
  url?: string;
  message?: string;
};

async function runHealthCheck(): Promise<HealthResult> {
  try {
    const url = `${env.GALASCOPE_API_URL}/dim_gc_pools`;
    const res = await fetch(url, {
      headers: {
        "Accept-Profile": "galascope",
        "Range-Unit": "items",
        "Range": "0-0",
      },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        error: `GalaScope returned ${res.status}`,
        detail: text.slice(0, 500),
        url: env.GALASCOPE_API_URL,
      };
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error: "Invalid JSON from GalaScope",
        detail: text.slice(0, 200),
        url: env.GALASCOPE_API_URL,
      };
    }
    const isArray = Array.isArray(data);
    return {
      ok: true,
      message: isArray ? `Got ${(data as unknown[]).length} row(s).` : "Connected.",
      url: env.GALASCOPE_API_URL,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      error: "Cannot reach GalaScope API",
      detail: message,
      url: env.GALASCOPE_API_URL,
    };
  }
}

function htmlPage(result: HealthResult): string {
  const title = result.ok ? "MoonWatcher — Connected" : "MoonWatcher — Not connected";
  const statusColor = result.ok ? "#22c55e" : "#eab308";
  const statusText = result.ok ? "Connected" : "Not connected";
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 600px; margin: 2rem auto; padding: 0 1rem; }
    h1 { font-size: 1.25rem; }
    .status { padding: 0.5rem 1rem; border-radius: 0.5rem; margin: 1rem 0; background: ${statusColor}20; color: ${statusColor}; font-weight: 600; }
    .detail { font-size: 0.875rem; color: #666; margin-top: 0.5rem; word-break: break-all; }
    a { color: #6366f1; }
  </style>
</head>
<body>
  <h1>MoonWatcher data connection</h1>
  <div class="status">${statusText}</div>
  ${result.url ? `<p><strong>URL:</strong> <code>${result.url}</code></p>` : ""}
  ${result.message ? `<p>${result.message}</p>` : ""}
  ${result.error ? `<p><strong>Error:</strong> ${result.error}</p>` : ""}
  ${result.detail ? `<p class="detail">${result.detail}</p>` : ""}
  <p><a href="/setup">Getting started</a> · <a href="/">Home</a></p>
</body>
</html>`;
}

/**
 * GET /api/health — Check if the GalaScope API is reachable.
 * Returns HTML when opened in browser (Accept: text/html), JSON otherwise.
 */
export async function GET(request: NextRequest) {
  const result = await runHealthCheck();
  const accept = request.headers.get("accept") ?? "";
  const wantsHtml = accept.includes("text/html");

  if (wantsHtml) {
    return new Response(htmlPage(result), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  return Response.json(result, { status: 200 });
}
