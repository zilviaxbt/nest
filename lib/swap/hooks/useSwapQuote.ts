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

/**
 * Debounced, cancellable quote fetching.
 *
 * - Debounces input changes (default 400ms).
 * - Cancels stale in-flight requests.
 * - Uses a monotonically increasing request id so an older response can never
 *   overwrite a newer one.
 */
export function useSwapQuote(input: UseSwapQuoteInput): UseSwapQuoteResult {
  const { debounceMs = 400 } = input;
  const [result, setResult] = useState<{ quote: NestSwapQuote; key: string } | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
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
    const reqId = ++latestReqId.current;
    controllerRef.current?.abort();
    if (!ready) {
      setResult(null);
      setError(null);
      setErrorCode(null);
      setLoading(false);
      controllerRef.current?.abort();
      return;
    }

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
          if (controller.signal.aborted || reqId !== latestReqId.current) return;
          setResult({ quote: res.quote, key });
          setError(null);
          setErrorCode(null);
        })
        .catch((e) => {
          if (controller.signal.aborted || reqId !== latestReqId.current) return;
          setResult(null);
          setError(e instanceof Error ? e.message : "Failed to fetch quote");
          setErrorCode(e instanceof SwapClientError ? e.code : "INTERNAL_ERROR");
        })
        .finally(() => {
          if (reqId === latestReqId.current) { setLoading(false); setSettledKey(key); }
        });
    }, debounceMs);

    return () => { clearTimeout(timer); controllerRef.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready, debounceMs]);

  return {
    quote: ready && result?.key === key ? result.quote : null,
    loading: ready && (loading || settledKey !== key),
    error: settledKey === key ? error : null,
    errorCode: settledKey === key ? errorCode : null,
    refresh,
  };
}
