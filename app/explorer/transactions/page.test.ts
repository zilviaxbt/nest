import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import Page from "./page";
import { explorerClient } from "@/lib/explorer/client";
vi.mock("@/lib/explorer/client", () => ({ explorerClient: { listTransactions: vi.fn() } }));
vi.mock("@/components/explorer/tables", () => ({ TransactionTable: () => null }));
// The production Next compiler uses automatic JSX; this test config uses classic JSX.
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

describe("transaction pagination", () => {
  it("passes an opaque cursor to the backend and prefers nextCursor in the pager", async () => {
    vi.mocked(explorerClient.listTransactions).mockResolvedValue({ items: [], cursor: 900, nextCursor: "900:4" });
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ cursor: "901:2" }) }));
    expect(explorerClient.listTransactions).toHaveBeenCalledWith(25, "901:2");
    expect(html).toContain("cursor=900%3A4");
  });
  it("retains the older backend's numeric cursor contract", async () => {
    vi.mocked(explorerClient.listTransactions).mockResolvedValue({ items: [], cursor: 900 });
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ cursor: "901" }) }));
    expect(explorerClient.listTransactions).toHaveBeenCalledWith(25, "901");
    expect(html).toContain("cursor=900");
  });
});
