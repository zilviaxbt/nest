import { timingSafeEqual } from "node:crypto";
import type { Request } from "express";

export function opsAuthAllowed(req: Request, token: string | undefined): boolean {
  if (!token) return false;
  let supplied = req.get("x-nest-ops-token");
  const basic = req.get("authorization");
  if (!supplied && basic?.startsWith("Basic ")) {
    const credentials = Buffer.from(basic.slice(6), "base64").toString("utf8");
    if (credentials.startsWith("ops:")) supplied = credentials.slice(4);
  }
  if (!supplied) return false;
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
