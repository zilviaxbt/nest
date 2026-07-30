/** Convert ipfs:// or http(s) logo URIs to a browser-loadable URL. */
export function resolveTokenLogoUri(uri: string | null | undefined): string | null {
  const trimmed = uri?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("ipfs://")) {
    const path = trimmed.slice(7).replace(/^ipfs\//i, "");
    return path ? `https://ipfs.io/ipfs/${path}` : null;
  }
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}
