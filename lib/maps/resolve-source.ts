import type { NextRequest } from "next/server";
import { parseMapsSource } from "./data-source";
import type { MapsDataSource } from "./types";

/** Read ?source= from query string (POST body override optional). */
export function resolveMapsSource(
  request: NextRequest,
  bodySource?: string | null,
): MapsDataSource {
  const fromQuery = request.nextUrl.searchParams.get("source");
  return parseMapsSource(bodySource ?? fromQuery);
}
