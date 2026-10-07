import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedV4.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blockedV6.addSubnet(address, prefix, "ipv6");

/** Includes mapped IPv4, documentation, transition, multicast and private ranges. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}

/**
 * Why a fetch produced no response. Callers branch on this, never on message
 * text. url, port, destination, redirect and limit are refusals of what the
 * URL asked for; timeout, busy and network are about this moment; encoding
 * is a server that compressed a body we asked to receive uncompressed.
 */
export type PublicHttpFailure =
  | "url"
  | "port"
  | "destination"
  | "redirect"
  | "limit"
  | "timeout"
  | "busy"
  | "network"
  | "encoding";

export class PublicHttpError extends Error {
  /**
   * Redirects already followed when this was raised; 0 means it concerns
   * the URL the caller passed. fetchPublicBytes sets it on the way out.
   */
  redirects = 0;

  constructor(
    readonly reason: PublicHttpFailure,
    message: string,
    /** The DNS or socket error code (ENOTFOUND, ECONNREFUSED…) behind a network failure. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "PublicHttpError";
  }
}

/** Sent unless the caller sets its own: some CDNs and WAF rule sets refuse requests that carry none. */
export const DEFAULT_USER_AGENT = "NestMetadataFetcher/1.0 (+https://nestapp.trade)";

export interface PublicHttpOptions {
  maxBytes: number;
  timeoutMs: number;
  headers?: Record<string, string>;
  /** Image metadata callers can accept a direct-image header without downloading it. */
  readBody?: (status: number, headers: IncomingHttpHeaders) => boolean;
}
export interface PublicHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

const MAX_INFLIGHT = 8;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/**
 * Connect failures that concern one address rather than the host. On these
 * the next checked address from the same DNS answer is tried while the
 * deadline lasts, which the fetch this replaced got from undici's Happy
 * Eyeballs (an AAAA answer on a box without working IPv6, say).
 */
const NEXT_ADDRESS_CODES = new Set(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);
let inflight = 0;
const failures = new Map<PublicHttpFailure, number>();

/**
 * Failed fetches since the process started, by reason. The image jobs log
 * this on their pass lines, so metadata lost to these rules (a custom port,
 * a private DNS answer, a server that compresses anyway) stays measurable.
 */
export function publicHttpFailureCounts(): Partial<Record<PublicHttpFailure, number>> {
  return Object.fromEntries(failures);
}

function networkError(error: unknown): PublicHttpError {
  const code = (error as { code?: unknown } | null)?.code;
  return new PublicHttpError(
    "network",
    error instanceof Error ? error.message : String(error),
    typeof code === "string" ? code : undefined,
  );
}

function parseUrl(input: string, base: URL | undefined, reason: "url" | "redirect"): URL {
  try {
    return new URL(input, base);
  } catch {
    throw new PublicHttpError(reason, "Unsupported metadata URL");
  }
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new PublicHttpError("timeout", "Metadata request timed out");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PublicHttpError("timeout", "Metadata request timed out")), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type CheckedAddress = { address: string; family: number };

async function resolveTarget(target: URL, deadline: number): Promise<CheckedAddress[]> {
  if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
    throw new PublicHttpError("url", "Unsupported metadata URL");
  }
  if (target.port && target.port !== "80" && target.port !== "443") {
    throw new PublicHttpError("port", "Unsupported metadata port");
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await beforeDeadline(
        lookup(hostname, { all: true, verbatim: true }).catch((error: unknown) => {
          throw networkError(error);
        }),
        deadline,
      );
  // Reject mixed public/private DNS answers too; never retry onto an unchecked IP.
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new PublicHttpError("destination", "Metadata destination must be public");
  }
  return addresses;
}

/** Caller headers (names lowercased) over the defaults; accept-encoding is always identity. */
function requestHeaders(custom: Record<string, string> | undefined): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": DEFAULT_USER_AGENT };
  for (const [name, value] of Object.entries(custom ?? {})) headers[name.toLowerCase()] = value;
  // Bodies are capped as they stream; decompressing would make that cap meaningless.
  headers["accept-encoding"] = "identity";
  return headers;
}

async function requestOnce(target: URL, options: PublicHttpOptions, deadline: number): Promise<PublicHttpResponse> {
  const addresses = await resolveTarget(target, deadline);
  for (let i = 0; ; i++) {
    try {
      return await requestVia(target, addresses[i], options, deadline);
    } catch (error) {
      const tryNext = error instanceof PublicHttpError && error.reason === "network" &&
        NEXT_ADDRESS_CODES.has(error.code ?? "") && i + 1 < addresses.length && Date.now() < deadline;
      if (!tryNext) throw error;
    }
  }
}

function requestVia(
  target: URL,
  approved: CheckedAddress,
  options: PublicHttpOptions,
  deadline: number,
): Promise<PublicHttpResponse> {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    let settled = false;
    const finish = (error: PublicHttpError | null, result?: PublicHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
    };
    // A fresh socket plus a pinned lookup prevents a second DNS resolution (rebinding)
    // and connection-pool reuse. TLS still verifies the original hostname.
    const req = transport(target, {
      agent: false,
      family: approved.family,
      lookup: (_hostname, _lookupOptions, callback) => callback(null, approved.address, approved.family),
      headers: requestHeaders(options.headers),
      maxHeaderSize: 16 * 1024,
    }, (res) => {
      const status = res.statusCode ?? 0;
      const result = { status, headers: res.headers, body: Buffer.alloc(0) };
      if (status < 200 || status >= 300 || options.readBody?.(status, res.headers) === false) {
        finish(null, result);
        res.destroy();
        return;
      }
      // identity was asked for: a server that compresses anyway is refused, never decoded.
      const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
      if (encoding !== "" && encoding !== "identity") {
        finish(new PublicHttpError("encoding", "Metadata response is compressed"));
        res.destroy();
        return;
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        finish(new PublicHttpError("limit", "Metadata response exceeds the download limit"));
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > options.maxBytes) {
          finish(new PublicHttpError("limit", "Metadata response exceeds the download limit"));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => finish(null, { ...result, body: Buffer.concat(chunks, size) }));
      res.on("error", (error: Error) => finish(networkError(error)));
      res.on("aborted", () => finish(new PublicHttpError("network", "Metadata response aborted")));
    });
    const timer = setTimeout(() => {
      finish(new PublicHttpError("timeout", "Metadata request timed out"));
      req.destroy();
    }, Math.max(1, deadline - Date.now()));
    req.on("error", (error: Error) => finish(networkError(error)));
    req.end();
  });
}

async function fetchWithinBounds(url: string, options: PublicHttpOptions): Promise<PublicHttpResponse> {
  if (inflight >= MAX_INFLIGHT) throw new PublicHttpError("busy", "Metadata downloader busy");
  inflight += 1;
  let redirects = 0;
  try {
    let target = parseUrl(url, undefined, "url");
    const deadline = Date.now() + options.timeoutMs;
    for (; ; redirects++) {
      const result = await requestOnce(target, options, deadline);
      if (!REDIRECT_STATUSES.has(result.status)) return result;
      const location = result.headers.location;
      if (!location || redirects >= MAX_REDIRECTS) throw new PublicHttpError("redirect", "Invalid metadata redirect");
      target = parseUrl(location, target, "redirect");
    }
  } catch (error) {
    if (error instanceof PublicHttpError) error.redirects = redirects;
    throw error;
  } finally {
    inflight -= 1;
  }
}

/**
 * Bounded HTTP(S) metadata fetch with DNS/IP pinning and redirect
 * revalidation. Its refusals, timeouts and the network failures it meets
 * are raised as PublicHttpError, and counted by reason.
 */
export async function fetchPublicBytes(url: string, options: PublicHttpOptions): Promise<PublicHttpResponse> {
  try {
    return await fetchWithinBounds(url, options);
  } catch (error) {
    if (error instanceof PublicHttpError) failures.set(error.reason, (failures.get(error.reason) ?? 0) + 1);
    throw error;
  }
}
