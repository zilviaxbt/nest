import type {
  AdvancePlanRequest,
  NestExecuteRequest,
  NestFeeTier,
  NestQuoteRequest,
  NestSwapConfig,
  NestSwapQuote,
  SubmissionReport,
  SwapErrorBody,
  SwapExecutionResponse,
  SwapStatusResponse,
  TokenRef,
} from "./types";
import { clearChatSession, readChatSession } from "@/lib/chat/session-client";
import { SESSION_HEADER } from "@/lib/chat/session-header";

function sessionHeaders(walletAddress: string): HeadersInit {
  const session = readChatSession(walletAddress);
  if (!session) throw new SwapClientError({ code: "WALLET_SESSION_REQUIRED", error: "Authorize your wallet to resume this swap.", retryable: true, correlationId: "" });
  return { "Content-Type": "application/json", [SESSION_HEADER]: session.token };
}

/** Error thrown by the swap client, carrying the structured server error. */
export class SwapClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly correlationId?: string;
  readonly requiresAcknowledgement: boolean;

  constructor(body: SwapErrorBody) {
    super(body.error);
    this.name = "SwapClientError";
    this.code = body.code;
    this.retryable = body.retryable;
    this.correlationId = body.correlationId;
    this.requiresAcknowledgement = body.requiresAcknowledgement ?? false;
  }
}

async function parse<T>(res: Response, walletAddress?: string): Promise<T> {
  if (res.status === 401 && walletAddress) {
    clearChatSession(walletAddress);
    throw new SwapClientError({ code: "WALLET_SESSION_REQUIRED", error: "Authorize your wallet to resume this swap.", retryable: true, correlationId: "" });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const body = json as SwapErrorBody;
    if (body && typeof body.code === "string") throw new SwapClientError(body);
    throw new SwapClientError({
      error: typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : "Request failed",
      code: "INTERNAL_ERROR",
      retryable: false,
      correlationId: "",
    });
  }
  return json as T;
}

export async function fetchSwapConfig(signal?: AbortSignal): Promise<NestSwapConfig> {
  return parse<NestSwapConfig>(await fetch("/api/swap/config", { signal }));
}

/** Treasury fee tier for a wallet, from its $NEST holdings (informational). */
export async function fetchFeeTier(
  address: string | null | undefined,
  signal?: AbortSignal
): Promise<NestFeeTier> {
  const qs = address ? `?address=${encodeURIComponent(address)}` : "";
  return parse<NestFeeTier>(await fetch(`/api/swap/fee-tier${qs}`, { signal, cache: "no-store" }));
}

export async function fetchTokenRef(
  chainId: number,
  address: string,
  signal?: AbortSignal
): Promise<{ token: TokenRef }> {
  return parse(
    await fetch(`/api/swap/token?chainId=${chainId}&address=${encodeURIComponent(address)}`, {
      signal,
    })
  );
}

export async function fetchQuote(
  req: NestQuoteRequest,
  signal?: AbortSignal
): Promise<{ quote: NestSwapQuote }> {
  return parse(
    await fetch("/api/swap/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
      signal,
    })
  );
}

export async function requestExecution(
  req: NestExecuteRequest
): Promise<SwapExecutionResponse> {
  return parse(
    await fetch("/api/swap/execute", {
      method: "POST",
      headers: sessionHeaders(req.walletAddress),
      body: JSON.stringify(req),
    }), req.walletAddress,
  );
}

export async function advancePlan(
  planId: string,
  req: AdvancePlanRequest,
  walletAddress: string,
): Promise<SwapExecutionResponse> {
  return parse(
    await fetch(`/api/swap/plans/${encodeURIComponent(planId)}/advance`, {
      method: "POST",
      headers: sessionHeaders(walletAddress),
      body: JSON.stringify(req),
    }), walletAddress,
  );
}

export async function fetchSwapStatus(swapId: string, walletAddress: string): Promise<SwapStatusResponse> {
  return parse(await fetch(`/api/swap/${encodeURIComponent(swapId)}/status`, { headers: sessionHeaders(walletAddress), cache: "no-store" }), walletAddress);
}

/** Live on-chain balances for specific tokens (RPC), used by the swap widget. */
export async function fetchLiveBalances(
  owner: string,
  tokens: { chainId: number; address: string }[],
  signal?: AbortSignal
): Promise<{
  balances: {
    chainId: number;
    address: `0x${string}`;
    balance: number;
    balanceRaw: string;
    decimals: number;
  }[];
}> {
  const params = new URLSearchParams({ owner });
  for (const t of tokens) {
    params.append("token", `${t.chainId}:${t.address}`);
  }
  return parse(await fetch(`/api/swap/balances?${params}`, { signal, cache: "no-store" }));
}

export async function reportSubmission(
  swapId: string,
  report: SubmissionReport,
  walletAddress: string,
): Promise<SwapStatusResponse> {
  return parse(
    await fetch(`/api/swap/${encodeURIComponent(swapId)}/submission`, {
      method: "POST",
      headers: sessionHeaders(walletAddress),
      body: JSON.stringify(report),
    }), walletAddress,
  );
}
