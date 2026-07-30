import { createPublicClient, http, type Address, type PublicClient } from "viem";

const LOGO_ABI = [
  {
    type: "function",
    name: "logo",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "string" }],
  },
] as const;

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

function clientFor(rpcUrl: string, existing?: PublicClient): PublicClient {
  return existing ?? createPublicClient({ transport: http(rpcUrl) });
}

/**
 * Read NOXA Fun `logo()` from token contracts (IPFS-hosted images at launch).
 * Returns map of lowercase address → https URL.
 */
export async function fetchTokenLogosFromChain(
  rpcUrl: string,
  tokens: Address[],
  opts?: { client?: PublicClient; concurrency?: number }
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))] as Address[];
  if (unique.length === 0) return out;

  const client = clientFor(rpcUrl, opts?.client);
  const concurrency = opts?.concurrency ?? 10;

  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (token) => {
        try {
          const raw = await client.readContract({
            address: token,
            abi: LOGO_ABI,
            functionName: "logo",
          });
          const url = resolveTokenLogoUri(String(raw));
          if (url) out.set(token.toLowerCase(), url);
        } catch {
          /* not a NOXA token or no logo() */
        }
      })
    );
  }

  return out;
}
