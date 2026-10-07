import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as status } from "./[swapId]/status/route";
import { POST as submission } from "./[swapId]/submission/route";
import { POST as execute } from "./execute/route";

const state = vi.hoisted(() => ({ owner: null as string | null, status: vi.fn(), submission: vi.fn(), execute: vi.fn() }));
vi.mock("@/app/api/_lib/session", () => ({
  resolveWalletSession: async () => state.owner,
  requireWalletSession: async () => state.owner ? { ok: true, address: state.owner } : { ok: false, response: Response.json({ error: "Unauthorized" }, { status: 401 }) },
}));
vi.mock("@/swap", async (load) => ({ ...await load<typeof import("@/swap")>(),
  getSwapServices: () => ({ swapService: { status: state.status, submission: state.submission, execute: state.execute } }) }));
vi.mock("@/lib/moderation/store", () => ({ isBanned: () => false }));
vi.mock("@/app/api/swap/_lib/http", () => ({ getClientIp: () => "test", newCorrelationId: () => "test", parseJsonBody: (r: Request) => r.json(),
  swapRateLimit: async () => true, reportSwapAttempt: () => {}, reportSwapSuccess: () => {},
  respondError: (e: { httpStatus?: number }) => Response.json({ error: "rejected" }, { status: e.httpStatus ?? 500 }) }));

const WALLET = "0x1111111111111111111111111111111111111111";
const context = { params: Promise.resolve({ swapId: "swap-1" }) };
beforeEach(() => { state.owner = null; vi.clearAllMocks(); state.status.mockResolvedValue({ status: "COMPLETED" }); state.submission.mockResolvedValue({ status: "SOURCE_TRANSACTION_SUBMITTED" }); });
describe("swap session identity", () => {
  it("does not treat an owner query parameter as proven identity", async () => {
    await status(new NextRequest(`http://localhost/api/swap/swap-1/status?walletAddress=${WALLET}`), context);
    expect(state.status).toHaveBeenCalledWith("swap-1", undefined);
  });
  it("uses the session wallet for private status details", async () => {
    state.owner = WALLET;
    await status(new NextRequest("http://localhost/api/swap/swap-1/status"), context);
    expect(state.status).toHaveBeenCalledWith("swap-1", WALLET);
  });
  it("rejects unauthenticated submission despite a body address", async () => {
    const response = await submission(new NextRequest("http://localhost/api/swap/swap-1/submission", { method: "POST", body: JSON.stringify({ walletAddress: WALLET }) }), context);
    expect(response.status).toBe(401); expect(state.submission).not.toHaveBeenCalled();
  });
  it("rejects execution claimed for another wallet", async () => {
    state.owner = WALLET;
    const response = await execute(new NextRequest("http://localhost/api/swap/execute", { method: "POST", body: JSON.stringify({ quoteId: "q", walletAddress: "0x2222222222222222222222222222222222222222" }) }));
    expect(response.status).toBe(403); expect(state.execute).not.toHaveBeenCalled();
  });
});
