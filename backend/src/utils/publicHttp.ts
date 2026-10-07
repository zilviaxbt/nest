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
let inflight = 0;

async function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Metadata request timed out");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Metadata request timed out")), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveTarget(target: URL, deadline: number) {
  if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
    throw new Error("Unsupported metadata URL");
  }
  if (target.port && target.port !== "80" && target.port !== "443") {
    throw new Error("Unsupported metadata port");
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await beforeDeadline(lookup(hostname, { all: true, verbatim: true }), deadline);
  // Reject mixed public/private DNS answers too; never retry onto an unchecked IP.
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new Error("Metadata destination must be public");
  }
  return addresses[0];
}

async function requestOnce(target: URL, options: PublicHttpOptions, deadline: number): Promise<PublicHttpResponse> {
  const approved = await resolveTarget(target, deadline);
  return new Promise((resolve, reject) => {
    const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
    let settled = false;
    const finish = (error: Error | null, result?: PublicHttpResponse) => {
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
      headers: { "accept-encoding": "identity", ...options.headers },
      maxHeaderSize: 16 * 1024,
    }, (res) => {
      const status = res.statusCode ?? 0;
      const result = { status, headers: res.headers, body: Buffer.alloc(0) };
      if (status < 200 || status >= 300 || options.readBody?.(status, res.headers) === false) {
        finish(null, result);
        res.destroy();
        return;
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        finish(new Error("Metadata response exceeds the download limit"));
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > options.maxBytes) {
          finish(new Error("Metadata response exceeds the download limit"));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => finish(null, { ...result, body: Buffer.concat(chunks, size) }));
      res.on("error", (error: Error) => finish(error));
      res.on("aborted", () => finish(new Error("Metadata response aborted")));
    });
    const timer = setTimeout(() => {
      finish(new Error("Metadata request timed out"));
      req.destroy();
    }, Math.max(1, deadline - Date.now()));
    req.on("error", (error: Error) => finish(error));
    req.end();
  });
}

/** Bounded HTTP(S) metadata fetch with DNS/IP pinning and redirect revalidation. */
export async function fetchPublicBytes(url: string, options: PublicHttpOptions): Promise<PublicHttpResponse> {
  if (inflight >= MAX_INFLIGHT) throw new Error("Metadata downloader busy");
  inflight += 1;
  try {
    let target = new URL(url);
    const deadline = Date.now() + options.timeoutMs;
    for (let redirects = 0; ; redirects++) {
      const result = await requestOnce(target, options, deadline);
      if (![301, 302, 303, 307, 308].includes(result.status)) return result;
      const location = result.headers.location;
      if (!location || redirects >= MAX_REDIRECTS) throw new Error("Invalid metadata redirect");
      target = new URL(location, target);
    }
  } finally {
    inflight -= 1;
  }
}
