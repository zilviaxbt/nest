import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { DELETE, PATCH } from "@/app/api/alerts/rules/[id]/route";
import { GET, POST } from "@/app/api/alerts/rules/route";
import { SESSION_HEADER } from "@/app/api/_lib/session";
import {
  createChatSession,
  issueChatNonce,
  resetMemoryChatAuth,
} from "@/lib/chat/auth";
import { buildChatSessionSignMessage } from "@/lib/chat/sign-message";
import { fetchUpstream, UpstreamTimeoutError } from "@/lib/http/fetch-upstream";
import { resetMemoryRateLimits } from "@/lib/rate-limit";

// The BFF must never reach a live backend from a test; UpstreamTimeoutError stays
// real so relayAlerts' instanceof branch is the one production takes.
vi.mock("@/lib/http/fetch-upstream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/http/fetch-upstream")>();
  return { ...actual, fetchUpstream: vi.fn() };
});
const upstream = vi.mocked(fetchUpstream);

const TARGET_CHECKSUM = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984";
const TARGET_LOWER = TARGET_CHECKSUM.toLowerCase();

beforeEach(() => {
  upstream.mockReset();
  resetMemoryRateLimits();
});

afterEach(() => {
  resetMemoryChatAuth();
});

/** A real 24h wallet session, minted the way the browser mints one. */
async function mintSession(account: PrivateKeyAccount): Promise<string> {
  const nonce = await issueChatNonce(account.address);
  const signature = await account.signMessage({
    message: buildChatSessionSignMessage({ address: account.address, nonce }),
  });
  const session = await createChatSession({ address: account.address, nonce, signature });
  return session!.token;
}

async function newWallet(): Promise<{ account: PrivateKeyAccount; token: string }> {
  const account = privateKeyToAccount(generatePrivateKey());
  return { account, token: await mintSession(account) };
}

function get(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/alerts/rules", { headers });
}

function write(
  method: "POST" | "PATCH" | "DELETE",
  body: unknown,
  headers: Record<string, string> = {},
  path = "/api/alerts/rules",
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

/** What the backend answered. */
function upstreamJson(status: number, body: unknown): void {
  upstream.mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

/** The one upstream call the handler made: its URL and parsed JSON body. */
function upstreamCall(): { url: string; method?: string; body: unknown } {
  const call = upstream.mock.calls.at(-1);
  if (!call) throw new Error("the backend was never called");
  const [url, init] = call as [string, RequestInit];
  return {
    url,
    method: init?.method,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  };
}

function ruleContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

const validCreate = (owner: string) => ({
  owner,
  condition: "TOKEN_WHALE_TRADE",
  target: TARGET_CHECKSUM,
  params: { minUsd: 10_000 },
});

describe("GET /api/alerts/rules", () => {
  it("401s without a session and never touches the backend", async () => {
    const res = await GET(get());
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("scopes the read to the session wallet and relays the list verbatim, no-store", async () => {
    const { account, token } = await newWallet();
    const payload = { rules: [{ id: 1, owner: account.address }], count: 1, cap: 30 };
    upstreamJson(200, payload);

    const res = await GET(get({ [SESSION_HEADER]: token }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(payload);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    // The owner is the proven wallet, taken from the session, not the request.
    expect(upstreamCall().url).toBe(
      `http://localhost:4000/api/alerts/rules?owner=${encodeURIComponent(account.address)}`,
    );
  });

  it("hides upstream trouble behind 502 / 504", async () => {
    const { token } = await newWallet();

    upstreamJson(500, { error: "pg pool exhausted" });
    const down = await GET(get({ [SESSION_HEADER]: token }));
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: "Alerts service is unavailable" });

    upstream.mockRejectedValueOnce(new UpstreamTimeoutError("http://x", 10_000));
    const slow = await GET(get({ [SESSION_HEADER]: token }));
    expect(slow.status).toBe(504);
    expect(await slow.json()).toEqual({ error: "Alerts service did not respond in time" });

    upstream.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const gone = await GET(get({ [SESSION_HEADER]: token }));
    expect(gone.status).toBe(502);
  });
});

describe("POST /api/alerts/rules — guard order", () => {
  it("checks the session before the body: garbage JSON from a stranger is a 401", async () => {
    const res = await POST(write("POST", "{not json"));
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON from an authorized wallet with a clean 400", async () => {
    const { token } = await newWallet();
    const res = await POST(write("POST", "{not json", { [SESSION_HEADER]: token }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Malformed JSON body" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses an oversized body with 413, before zod and before the backend", async () => {
    const { account, token } = await newWallet();
    const huge = {
      ...validCreate(account.address),
      params: { minUsd: 1, note: "x".repeat(20_000) },
    };

    const res = await POST(write("POST", huge, { [SESSION_HEADER]: token }));

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Request body too large" });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("caps on real bytes, not UTF-16 length", async () => {
    const { account, token } = await newWallet();
    // 5,000 astral chars = 20,000 UTF-8 bytes, but a `.length` check sees 10,000.
    const payload = JSON.stringify({
      ...validCreate(account.address),
      params: { minUsd: 1, note: "𝟘".repeat(5_000) },
    });
    expect(payload.length).toBeLessThan(16 * 1024);

    const res = await POST(write("POST", payload, { [SESSION_HEADER]: token }));

    expect(res.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("schema runs before the owner check — an unknown key is a 400, not a 403", async () => {
    const { token } = await newWallet();
    const stranger = privateKeyToAccount(generatePrivateKey());
    const res = await POST(
      write(
        "POST",
        { ...validCreate(stranger.address), channels: ["EMAIL"] },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; details?: unknown };
    expect(body.error).toBe("Invalid parameters");
    expect(body.details).toBeDefined();
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("the owner check runs before target/params validation — a foreign owner is a 403", async () => {
    const { token } = await newWallet();
    const stranger = privateKeyToAccount(generatePrivateKey());
    const res = await POST(
      write(
        "POST",
        { ...validCreate(stranger.address), target: "0x" + "0".repeat(40), params: {} },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Session wallet does not match the alert owner" });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses a bad target and bad params with the registry's own sentence", async () => {
    const { account, token } = await newWallet();

    const badTarget = await POST(
      write(
        "POST",
        { ...validCreate(account.address), target: TARGET_CHECKSUM.replace("F984", "f984") },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(badTarget.status).toBe(400);
    expect(await badTarget.json()).toEqual({
      error: "target must be a valid token address (bad checksum?)",
    });

    const badParams = await POST(
      write(
        "POST",
        { ...validCreate(account.address), params: { minUsd: 0 } },
        { [SESSION_HEADER]: token },
      ),
    );
    expect(badParams.status).toBe(400);
    expect(((await badParams.json()) as { error: string }).error).toMatch(/^params\.minUsd: /);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("POST /api/alerts/rules — what reaches the backend", () => {
  it("stamps the session's owner, lowercases the target and normalizes params", async () => {
    const { account, token } = await newWallet();
    upstreamJson(201, { rule: { id: 42 } });

    // The client states the owner in its own casing; the session's copy is what travels.
    const res = await POST(
      write(
        "POST",
        { ...validCreate(account.address.toLowerCase()), oneShot: true },
        { [SESSION_HEADER]: token },
      ),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ rule: { id: 42 } });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");

    const call = upstreamCall();
    expect(call.method).toBe("POST");
    expect(call.url).toBe("http://localhost:4000/api/alerts/rules");
    expect(call.body).toEqual({
      owner: account.address,
      condition: "TOKEN_WHALE_TRADE",
      target: TARGET_LOWER,
      params: { minUsd: 10_000, side: "both" }, // side default applied here
      oneShot: true,
    });
  });

  it("omits optional fields the client did not send", async () => {
    const { account, token } = await newWallet();
    upstreamJson(201, { rule: { id: 43 } });

    await POST(write("POST", validCreate(account.address), { [SESSION_HEADER]: token }));

    const body = upstreamCall().body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["condition", "owner", "params", "target"]);
  });

  it("forwards the picker's display label, scrubbed by the shared schema", async () => {
    const { account, token } = await newWallet();
    upstreamJson(201, { rule: { id: 44 } });

    await POST(
      write(
        "POST",
        // Control and bidi characters are what a paste can carry; the label the
        // backend stores must be the readable part and nothing else.
        { ...validCreate(account.address), label: "  CASHCAT‮ / WETH  " },
        { [SESSION_HEADER]: token },
      ),
    );

    expect((upstreamCall().body as { label: string }).label).toBe("CASHCAT / WETH");
  });

  it("a label that scrubs down to nothing is sent as no label at all", async () => {
    const { account, token } = await newWallet();
    upstreamJson(201, { rule: { id: 45 } });

    await POST(
      write("POST", { ...validCreate(account.address), label: "​‮  " }, {
        [SESSION_HEADER]: token,
      }),
    );

    // Absent, not null: the row falls back to the address rather than storing
    // an empty name the reader would have to special-case.
    expect(Object.keys(upstreamCall().body as object)).not.toContain("label");
  });

  it("reshapes the backend's cap refusal into { error, limit } for the create flow", async () => {
    const { account, token } = await newWallet();
    upstreamJson(409, {
      error: "rule limit reached (30 per wallet — delete one to free a slot)",
      cap: 30,
    });

    const res = await POST(write("POST", validCreate(account.address), { [SESSION_HEADER]: token }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "rule limit reached (30 per wallet — delete one to free a slot)",
      limit: 30,
    });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("a cap refusal without a numeric cap keeps the sentence and drops the field", async () => {
    const { account, token } = await newWallet();
    upstreamJson(409, { error: "rule limit reached" });

    const res = await POST(write("POST", validCreate(account.address), { [SESSION_HEADER]: token }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "rule limit reached" });
  });

  it("passes a backend 400 through (schema drift is worth saying out loud)", async () => {
    const { account, token } = await newWallet();
    upstreamJson(400, { error: "params.minUsd: must be a positive number" });

    const res = await POST(write("POST", validCreate(account.address), { [SESSION_HEADER]: token }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "params.minUsd: must be a positive number" });
  });
});

describe("PATCH /api/alerts/rules/:id", () => {
  it("401s without a session; 400s on an id that is not a positive integer", async () => {
    const { account } = await newWallet();
    const anon = await PATCH(
      write("PATCH", { owner: account.address, enabled: false }, {}, "/api/alerts/rules/12"),
      ruleContext("12"),
    );
    expect(anon.status).toBe(401);

    const { account: mine, token } = await newWallet();
    for (const id of ["abc", "0", "-3", "1.5"]) {
      const res = await PATCH(
        write(
          "PATCH",
          { owner: mine.address, enabled: false },
          { [SESSION_HEADER]: token },
          `/api/alerts/rules/${id}`,
        ),
        ruleContext(id),
      );
      expect(res.status, `id=${id}`).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid rule id" });
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("403s on a foreign owner and 400s on a patch that changes nothing", async () => {
    const { token } = await newWallet();
    const stranger = privateKeyToAccount(generatePrivateKey());

    const foreign = await PATCH(
      write(
        "PATCH",
        { owner: stranger.address, enabled: false },
        { [SESSION_HEADER]: token },
        "/api/alerts/rules/12",
      ),
      ruleContext("12"),
    );
    expect(foreign.status).toBe(403);

    const { account: mine, token: myToken } = await newWallet();
    const empty = await PATCH(
      write("PATCH", { owner: mine.address }, { [SESSION_HEADER]: myToken }, "/api/alerts/rules/12"),
      ruleContext("12"),
    );
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe("Invalid parameters");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("sends only the fields being changed, under the session's owner", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { rule: { id: 12, enabled: false } });

    const res = await PATCH(
      write(
        "PATCH",
        { owner: account.address.toLowerCase(), enabled: false },
        { [SESSION_HEADER]: token },
        "/api/alerts/rules/12",
      ),
      ruleContext("12"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const call = upstreamCall();
    expect(call.method).toBe("PATCH");
    expect(call.url).toBe("http://localhost:4000/api/alerts/rules/12");
    expect(call.body).toEqual({ owner: account.address, enabled: false });
  });

  it("relays 'rule not found' unchanged — a foreign id must look like a missing one", async () => {
    const { account, token } = await newWallet();
    upstreamJson(404, { error: "rule not found" });

    const res = await PATCH(
      write(
        "PATCH",
        { owner: account.address, enabled: true },
        { [SESSION_HEADER]: token },
        "/api/alerts/rules/999",
      ),
      ruleContext("999"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "rule not found" });
  });
});

describe("DELETE /api/alerts/rules/:id", () => {
  it("401s without a session", async () => {
    const res = await DELETE(
      write("DELETE", undefined, {}, "/api/alerts/rules/12"),
      ruleContext("12"),
    );
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("scopes the delete to the session wallet and sends no body", async () => {
    const { account, token } = await newWallet();
    upstreamJson(200, { deleted: true });

    const res = await DELETE(
      write("DELETE", undefined, { [SESSION_HEADER]: token }, "/api/alerts/rules/12"),
      ruleContext("12"),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const call = upstreamCall();
    expect(call.method).toBe("DELETE");
    expect(call.body).toBeUndefined();
    expect(call.url).toBe(
      `http://localhost:4000/api/alerts/rules/12?owner=${encodeURIComponent(account.address)}`,
    );
  });

  it("404s for an id this wallet does not own, same as a missing one", async () => {
    const { token } = await newWallet();
    upstreamJson(404, { error: "rule not found" });

    const res = await DELETE(
      write("DELETE", undefined, { [SESSION_HEADER]: token }, "/api/alerts/rules/777"),
      ruleContext("777"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "rule not found" });
  });
});
