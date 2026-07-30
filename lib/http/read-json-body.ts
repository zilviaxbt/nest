/**
 * JSON body reader with a hard byte cap, so an oversized payload is rejected
 * before a handler starts a store read-modify-write.
 */

import type { NextRequest } from "next/server";

import { apiError } from "@/lib/api-error";

/** Ample for the social/guild payloads (addresses, uuids, short strings). */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024;

export type JsonBodyResult<T> = { ok: true; data: T } | { ok: false; response: Response };

export async function readJsonBody<T = unknown>(
  request: NextRequest,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<JsonBodyResult<T>> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, response: apiError(new Error("Request body too large"), 413) };
  }

  let raw: ArrayBuffer;
  try {
    raw = await request.arrayBuffer();
  } catch {
    return { ok: false, response: apiError(new Error("Could not read request body"), 400) };
  }

  // Bytes, not string length: a multi-byte payload is up to 3x its UTF-16 length.
  if (raw.byteLength > maxBytes) {
    return { ok: false, response: apiError(new Error("Request body too large"), 413) };
  }

  try {
    return { ok: true, data: JSON.parse(new TextDecoder().decode(raw)) as T };
  } catch {
    return { ok: false, response: apiError(new Error("Invalid JSON body"), 400) };
  }
}
