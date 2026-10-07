"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchQuote, SwapClientError } from "../client";
import type { NestQuoteRequest, NestSwapQuote } from "../types";

export interface UseSwapQuoteInput {
  swapper?: `0x${string}` | null;
  tokenInChainId?: number;
  tokenOutChainId?: number;
  tokenIn?: `0x${string}`;
  tokenOut?: `0x${string}`;
  /** Base-unit integer string, or empty when the amount is invalid. */
  amount?: string;
  slippageBps?: number;
  /** Debounce delay for amount changes (ms). */
  debounceMs?: number;
}

export interface UseSwapQuoteResult {
  quote: NestSwapQuote | null;
  loading: boolean;
  error: string | null;
  errorCode: string | null;
  refresh: () => void;
}

/** Which wallet a quote or quote error belongs to; addresses compare case-insensitively. */
function swapperKey(swapper: string | null | undefined): string | null {
  return swapper ? swapper.toLowerCase() : null;
}

/**
 * Debounced, cancellable quote fetching.
 *
 * - Debounces input changes (default 400ms).
 * - Cancels stale in-flight requests.
 * - Uses a monotonically increasing request id so an older response can never
 *   overwrite a newer one.
 * - Never returns one wallet's quote or quote error for another: a quote is
 *   priced for its swapper (fee tier) and bound to it server-side, so after a
 *   wallet switch the hook reports a fetch in progress, with no quote, until
 *   the new wallet's own result lands.
 */
export function useSwapQuote(input: UseSwapQuoteInput): UseSwapQuoteResult {
  const { debounceMs = 400 } = input;
  const [quote, setQuote] = useState<NestSwapQuote | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // The swapper the quote or error on hand was fetched for.
  const [resultFor, setResultFor] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  const latestReqId = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const ready =
    Boolean(input.swapper) &&
    Boolean(input.tokenIn) &&
    Boolean(input.tokenOut) &&
    Boolean(input.tokenInChainId) &&
    Boolean(input.tokenOutChainId) &&
    Boolean(input.amount) &&
    input.amount !== "0";

  const key = JSON.stringify({
    s: input.swapper,
    ic: input.tokenInChainId,
    oc: input.tokenOutChainId,
    i: input.tokenIn,
    o: input.tokenOut,
    a: input.amount,
    sl: input.slippageBps,
    n: nonce,
  });

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!ready) {
      setQuote(null);
      setError(null);
      setErrorCode(null);
      setResultFor(null);
      setLoading(false);
      controllerRef.current?.abort();
      return;
    }

    const reqId = ++latestReqId.current;
    const reqFor = swapperKey(input.swapper);
    const timer = setTimeout(() => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setLoading(true);

      const req: NestQuoteRequest = {
        swapper: input.swapper as `0x${string}`,
        tokenInChainId: input.tokenInChainId!,
        tokenOutChainId: input.tokenOutChainId!,
        tokenIn: input.tokenIn as `0x${string}`,
        tokenOut: input.tokenOut as `0x${string}`,
        amount: input.amount!,
        tradeType: "EXACT_INPUT",
        slippageBps: input.slippageBps,
      };

      fetchQuote(req, controller.signal)
        .then((res) => {
          if (reqId !== latestReqId.current) return; // stale
          setQuote(res.quote);
          setError(null);
          setErrorCode(null);
          setResultFor(reqFor);
        })
        .catch((e) => {
          if (controller.signal.aborted || reqId !== latestReqId.current) return;
          setQuote(null);
          setError(e instanceof Error ? e.message : "Failed to fetch quote");
          setErrorCode(e instanceof SwapClientError ? e.code : "INTERNAL_ERROR");
          setResultFor(reqFor);
        })
        .finally(() => {
          if (reqId === latestReqId.current) setLoading(false);
        });
    }, debounceMs);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready, debounceMs]);

  // Another wallet's result is withheld; while inputs are complete, a fetch for
  // the connected wallet is due (debounced) or out, so it reads as loading.
  const otherWallet = resultFor !== null && resultFor !== swapperKey(input.swapper);
  if (otherWallet) {
    return { quote: null, loading: loading || ready, error: null, errorCode: null, refresh };
  }
  return { quote, loading, error, errorCode, refresh };
}
