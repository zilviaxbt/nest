import { SwapError } from "../domain/errors";
import { validateApprovalTransaction, validatePermitTypedData } from "../domain/action-binding";
import { validateWalletTransaction } from "../domain/tx-validation";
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
    walletAddress: `0x${string}`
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

    const approval = await this.deps.provider.getApprovalStatus({
      chainId: quote.tokenInChainId,
      token: quote.tokenIn.address as `0x${string}`,
      owner: walletAddress,
      amount: quote.amountIn,
      permit2Disabled: quote.permit2Disabled,
    });
    if (approval.kind !== "NONE" && approval.chainId !== quote.tokenInChainId) {
      throw new SwapError("NETWORK_MISMATCH", "Approval targets an unexpected chain.");
    }
    if (approval.kind === "TRANSACTION") {
      validateWalletTransaction(approval.transaction, quote.tokenInChainId);
      const metadata = validateApprovalTransaction(approval.transaction, { token: quote.tokenIn.address,
        amount: quote.amountIn, permit2Disabled: quote.permit2Disabled });
      return { ...approval, token: quote.tokenIn.address as `0x${string}`, ...metadata };
    }
    if (approval.kind === "TYPED_DATA") validatePermitTypedData(approval.typedData, {
      chainId: quote.tokenInChainId, token: quote.tokenIn.address, amount: quote.amountIn });
    return approval;
  }
}
