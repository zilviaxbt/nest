import type {
  AdvancePlanRequest,
  NestExecuteRequest,
  NestFeeTier,
  NestQuoteRequest,
  NestSwapConfig,
  NestSwapQuote,
  SubmissionReport,
  SwapErrorBody,
  SwapErrorToken,
  SwapExecutionResponse,
  SwapStatusResponse,
  SwapTokenResponse,
  TokenRef,
} from "./types";

/** Error thrown by the swap client, carrying the structured server error. */
export class SwapClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly correlationId?: string;
  readonly requiresAcknowledgement: boolean;
  /** The refused token on REGION_RESTRICTED (HTTP 451). */
  readonly token?: SwapErrorToken;

  constructor(body: SwapErrorBody) {
    super(body.error);
    this.name = "SwapClientError";
    this.code = body.code;
    this.retryable = body.retryable;
    this.correlationId = body.correlationId;
    this.requiresAcknowledgement = body.requiresAcknowledgement ?? false;
    this.token = body.token;
  }
}

async function parse<T>(res: Response): Promise<T> {
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const body = json as SwapErrorBody;
    if (body && typeof body.code === "string") throw new SwapClientError(body);
    throw new SwapClientError({
      error: "Request failed",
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

/**
 * Resolve a token AND whether this viewer may swap it. The answer is per viewer,
 * so it is never cached; a response without `restriction` (an older server)
 * reads as unrestricted, and the server still refuses at quote and execute.
 */
export async function fetchTokenRef(
  chainId: number,
  address: string,
  signal?: AbortSignal
): Promise<SwapTokenResponse> {
  const res = await parse<{ token: TokenRef; restriction?: SwapTokenResponse["restriction"] }>(
    await fetch(`/api/swap/token?chainId=${chainId}&address=${encodeURIComponent(address)}`, {
      signal,
      cache: "no-store",
    })
  );
  return { token: res.token, restriction: res.restriction ?? null };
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
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    })
  );
}

export async function advancePlan(
  planId: string,
  req: AdvancePlanRequest
): Promise<SwapExecutionResponse> {
  return parse(
    await fetch(`/api/swap/plans/${encodeURIComponent(planId)}/advance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    })
  );
}

export async function fetchSwapStatus(swapId: string): Promise<SwapStatusResponse> {
  return parse(await fetch(`/api/swap/${encodeURIComponent(swapId)}/status`));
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
  report: SubmissionReport
): Promise<SwapStatusResponse> {
  return parse(
    await fetch(`/api/swap/${encodeURIComponent(swapId)}/submission`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report),
    })
  );
}
