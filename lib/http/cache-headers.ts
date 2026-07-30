/** Standard Cache-Control helpers for BFF responses. */

export function publicCache(sMaxAgeSeconds: number, staleWhileRevalidateSeconds: number): HeadersInit {
  return {
    "Cache-Control": `public, s-maxage=${sMaxAgeSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`,
  };
}

export function privateNoStore(): HeadersInit {
  return { "Cache-Control": "private, no-store" };
}
