import { SwapError } from "../domain/errors";
import { assertRegionAllows, storedSide, type SwapRequestContext } from "../domain/region-policy";
import type { ApprovalRequirement, SwapProvider } from "../provider/swap-provider";
import type { QuoteStore } from "../stores/quote-store";

export interface ApprovalServiceDeps {
  provider: SwapProvider;
  quoteStore: QuoteStore;
}

/**
 * Resolves the normalized approval requirement for a stored quote. The spender
 * is always the value returned by the provider — never guessed, and never a
 * Nest treasury address.
 */
export class ApprovalService {
  constructor(private readonly deps: ApprovalServiceDeps) {}

  async getApproval(
    quoteId: string,
    walletAddress: `0x${string}`,
    region: SwapRequestContext
  ): Promise<ApprovalRequirement> {
    const quote = await this.deps.quoteStore.get(quoteId);
    if (!quote) {
      throw new SwapError("QUOTE_NOT_FOUND", "Quote not found or expired.");
    }
    if (quote.walletAddress.toLowerCase() !== walletAddress.toLowerCase()) {
      throw new SwapError("WALLET_MISMATCH", "This quote belongs to a different wallet.");
    }
    if (Date.now() > quote.expiresAt) {
      throw new SwapError("QUOTE_EXPIRED", "Quote has expired. Please request a new quote.");
    }

    // Region, on this request's country, before the provider's /check_approval.
    assertRegionAllows(
      region,
      storedSide(quote.tokenIn, quote.stockTokens?.tokenIn),
      storedSide(quote.tokenOut, quote.stockTokens?.tokenOut),
      "approval"
    );

    return this.deps.provider.getApprovalStatus({
      chainId: quote.tokenInChainId,
      token: quote.tokenIn.address as `0x${string}`,
      owner: walletAddress,
      amount: quote.amountIn,
      permit2Disabled: quote.permit2Disabled,
    });
  }
}
