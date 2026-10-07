import { z } from "zod";

/**
 * Runtime schemas for the Uniswap Trading API network boundary.
 *
 * We isolate `unknown` here and parse it defensively. Envelopes are validated
 * strictly enough to branch safely; inner provider objects (the `quote`, step
 * `payload`, typed data) are preserved verbatim with `.passthrough()` so that
 * execution echoes back exactly what the provider returned and schema drift in
 * sub-fields does not break the whole flow.
 */

export const addressLike = z.string().min(1);
export const numericString = z.string().regex(/^\d+$/, "expected base-unit integer string");

export const transactionRequestSchema = z
  .object({
    to: z.string().min(1),
    from: z.string().optional(),
    data: z.string().optional(),
    value: z.string().optional(),
    chainId: z.number().int().positive(),
    gasLimit: z.string().optional(),
    gas: z.string().optional(),
    maxFeePerGas: z.string().optional(),
    maxPriorityFeePerGas: z.string().optional(),
    gasPrice: z.string().optional(),
  })
  .passthrough();

export type RawTransactionRequest = z.infer<typeof transactionRequestSchema>;

export const permitDataSchema = z
  .object({
    domain: z.record(z.string(), z.unknown()),
    types: z.record(z.string(), z.unknown()),
    values: z.record(z.string(), z.unknown()),
  })
  .passthrough();

export type RawPermitData = z.infer<typeof permitDataSchema>;

/** Inner quote object; kept permissive and preserved verbatim for execution. */
export const innerQuoteSchema = z
  .object({
    quoteId: z.string().optional(),
    tradeType: z.string().optional(),
    tokenInChainId: z.number().optional(),
    tokenOutChainId: z.number().optional(),
    input: z
      .object({ amount: z.string().optional(), token: z.string().optional() })
      .passthrough()
      .optional(),
    output: z
      .object({
        amount: z.string().optional(),
        token: z.string().optional(),
        recipient: z.string().optional(),
      })
      .passthrough()
      .optional(),
    quote: z.string().optional(),
    amount: z.string().optional(),
    amountDecimals: z.string().optional(),
    quoteDecimals: z.string().optional(),
    minAmountOut: z.string().optional(),
    minimumAmountOut: z.string().optional(),
    slippage: z.number().optional(),
    gasFee: z.string().optional(),
    gasFeeUSD: z.string().optional(),
    gasUseEstimateUSD: z.string().optional(),
    priceImpact: z.number().optional(),
    portionAmount: z.string().optional(),
    portionBips: z.number().optional(),
    aggregatedOutputs: z
      .array(
        z
          .object({
            amount: z.string().optional(),
            token: z.string().optional(),
            recipient: z.string().optional(),
            fee: z.string().optional(),
          })
          .passthrough()
      )
      .optional(),
    estimatedTime: z.number().optional(),
    bridgeFee: z.string().optional(),
    bridgeFeeUSD: z.string().optional(),
  })
  .passthrough();

export const quoteResponseSchema = z
  .object({
    requestId: z.string().optional(),
    routing: z.enum(["CLASSIC", "WRAP", "UNWRAP", "BRIDGE", "DUTCH_V2", "DUTCH_V3", "PRIORITY", "CHAINED"]),
    quote: innerQuoteSchema,
    permitData: permitDataSchema.nullish(),
  })
  .passthrough();

export type RawQuoteResponse = z.infer<typeof quoteResponseSchema>;

export const checkApprovalResponseSchema = z
  .object({
    approval: transactionRequestSchema.nullish(),
    cancel: transactionRequestSchema.nullish(),
    requestId: z.string().optional(),
  })
  .passthrough();

export const swapResponseSchema = z
  .object({
    swap: transactionRequestSchema,
    requestId: z.string().optional(),
    gasFee: z.string().optional(),
  })
  .passthrough();

export const orderResponseSchema = z
  .object({
    orderId: z.string().optional(),
    orderHash: z.string().optional(),
    requestId: z.string().optional(),
  })
  .passthrough();

export const planStepSchema = z
  .object({
    stepIndex: z.number().int().nonnegative(),
    stepType: z.string().optional(),
    method: z.string(),
    payloadType: z.string(),
    status: z.string(),
    payload: z.unknown().optional(),
    chainId: z.number().int().positive().optional(),
    tokenInChainId: z.number().int().positive().optional(),
    tokenOut: z.string().optional(),
    tokenOutChainId: z.number().optional(),
    amountOut: z.string().optional(),
    actualAmountOut: numericString.optional(),
    provider: z.string().optional(),
    estimatedTime: z.number().optional(),
  })
  .passthrough();

export const planResponseSchema = z
  .object({
    planId: z.string(),
    status: z.string(),
    currentStepIndex: z.number(),
    expectedOutput: z.string().optional(),
    steps: z.array(planStepSchema),
    requestId: z.string().optional(),
  })
  .passthrough();

export type RawPlanResponse = z.infer<typeof planResponseSchema>;
export type RawPlanStep = z.infer<typeof planStepSchema>;

export const swapStatusResponseSchema = z
  .object({
    swaps: z
      .array(
        z
          .object({
            swapType: z.string().optional(),
            status: z.string().optional(),
            txHash: z.string().optional(),
          })
          .passthrough()
      )
      .optional(),
    status: z.string().optional(),
  })
  .passthrough();

export const orderStatusResponseSchema = z
  .object({
    orders: z
      .array(
        z
          .object({
            orderStatus: z.string().optional(),
            status: z.string().optional(),
            txHash: z.string().optional(),
            orderId: z.string().optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();
