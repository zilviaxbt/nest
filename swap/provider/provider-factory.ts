import { getSwapConfig } from "../config/swap-config";
import { MockSwapProvider } from "./mock-swap-provider";
import type { SwapProvider } from "./swap-provider";
import { UniswapClient } from "./uniswap/uniswap-client";
import { UniswapSwapProvider } from "./uniswap/uniswap-adapter";

let cached: SwapProvider | null = null;

/**
 * Select the active swap provider.
 *
 * SAFEGUARD: the mock provider can never be selected in production. If the
 * Uniswap API key is missing in production, we still return the Uniswap provider
 * (which will surface a PROVIDER_UNAVAILABLE error) rather than silently serving
 * fabricated quotes.
 */
export function getSwapProvider(fetchImpl?: typeof fetch): SwapProvider {
  if (cached) return cached;
  const cfg = getSwapConfig();
  const isProd = process.env.NODE_ENV === "production";

  if (cfg.provider === "mock") {
    if (isProd) {
      throw new Error("Mock swap provider is not permitted in production.");
    }
    cached = new MockSwapProvider();
    return cached;
  }

  const client = new UniswapClient({
    apiKey: cfg.uniswap.apiKey,
    baseUrl: cfg.uniswap.baseUrl,
    universalRouterVersion: cfg.uniswap.universalRouterVersion,
    timeoutMs: cfg.uniswap.timeoutMs,
    fetchImpl,
  });
  cached = new UniswapSwapProvider(client);
  return cached;
}

/** Test-only override so integration tests can inject a mocked fetch/provider. */
export function setSwapProviderForTests(provider: SwapProvider | null): void {
  cached = provider;
}
