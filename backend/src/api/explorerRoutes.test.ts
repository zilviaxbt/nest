import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { describe, expect, it, vi } from "vitest";
import { createExplorerRouter } from "./explorerRoutes";
import type { ExplorerService } from "../services/ExplorerService";
import { makeEnv } from "../test/kit";
const address = `0x${"ab".repeat(20)}`;

function call(router: Router, path: string, cursor: string): Promise<unknown> {
  type Layer = { route?: { path: string; stack: { handle: RequestHandler }[] } };
  const layer = (router as unknown as { stack: Layer[] }).stack.find(l => l.route?.path === path)!;
  return new Promise((resolve, reject) => {
    const request = { query: { cursor }, params: { address } } as unknown as Request;
    const response = { json: resolve } as unknown as Response;
    layer.route!.stack[0].handle(request, response, reject as NextFunction);
  });
}

describe("explorer composite cursor route boundary", () => {
  it("preserves the full tuple for global and address transaction/transfer lists", async () => {
    const service = { listTransactions: vi.fn(async () => ({})), addressTransactions: vi.fn(async () => ({})),
      addressTransfers: vi.fn(async () => ({})) };
    const router = createExplorerRouter(service as unknown as ExplorerService, makeEnv().logger);
    await call(router, "/transactions", "900:4");
    await call(router, "/addresses/:address/transactions", "900:4");
    await call(router, "/addresses/:address/transfers", "900:7");
    expect(service.listTransactions).toHaveBeenCalledWith(25, "900:4");
    expect(service.addressTransactions).toHaveBeenCalledWith(address, "all", 25, "900:4");
    expect(service.addressTransfers).toHaveBeenCalledWith(address, 25, "900:7");
  });
  it("retains bare blocks and discards malformed composites", async () => {
    const service = { listTransactions: vi.fn(async () => ({})) };
    const router = createExplorerRouter(service as unknown as ExplorerService, makeEnv().logger);
    await call(router, "/transactions", "900");
    expect(service.listTransactions).toHaveBeenLastCalledWith(25, "900");
    await call(router, "/transactions", "900:4junk");
    expect(service.listTransactions).toHaveBeenLastCalledWith(25, undefined);
  });
});
