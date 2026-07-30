/**
 * Structured logging for the swap domain.
 *
 * Never logs API keys, private keys, seed phrases, full auth headers, or raw
 * user signatures. Wallet addresses are truncated. Provider payloads are not
 * logged verbatim.
 */

const SECRET_KEYS = /(api[-_]?key|authorization|secret|private[-_]?key|mnemonic|seed|signature)/i;

function redactValue(key: string, value: unknown): unknown {
  if (SECRET_KEYS.test(key)) return "[redacted]";
  if (typeof value === "string" && /^0x[0-9a-fA-F]{130,}$/.test(value)) {
    // Long hex blobs (signatures) — redact.
    return "[redacted-hex]";
  }
  return value;
}

export function truncateAddress(address?: string): string | undefined {
  if (!address) return undefined;
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export interface SwapLogFields {
  correlationId?: string;
  swapId?: string;
  quoteId?: string;
  planId?: string;
  orderId?: string;
  walletAddress?: string;
  tokenInChainId?: number;
  tokenOutChainId?: number;
  routeKind?: string;
  provider?: string;
  durationMs?: number;
  upstreamStatus?: number;
  code?: string;
  status?: string;
  [key: string]: unknown;
}

function sanitize(fields: SwapLogFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === "walletAddress") {
      out[k] = truncateAddress(v as string);
    } else {
      out[k] = redactValue(k, v);
    }
  }
  return out;
}

export const swapLogger = {
  info(message: string, fields: SwapLogFields = {}): void {
    console.log(JSON.stringify({ level: "info", scope: "swap", message, ...sanitize(fields) }));
  },
  warn(message: string, fields: SwapLogFields = {}): void {
    console.warn(JSON.stringify({ level: "warn", scope: "swap", message, ...sanitize(fields) }));
  },
  error(message: string, fields: SwapLogFields = {}): void {
    console.error(JSON.stringify({ level: "error", scope: "swap", message, ...sanitize(fields) }));
  },
};
