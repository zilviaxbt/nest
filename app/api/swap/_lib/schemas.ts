import { z } from "zod";
import { isAddress } from "viem";

const address = z.string().refine((v) => isAddress(v), "invalid address");
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "invalid transaction hash");
const signature = z.string().regex(/^0x[0-9a-fA-F]+$/, "invalid signature");
const baseUnitAmount = z.string().regex(/^\d+$/, "amount must be a base-unit integer string");

export const quoteRequestSchema = z.object({
  swapper: address,
  tokenInChainId: z.number().int().positive(),
  tokenOutChainId: z.number().int().positive(),
  tokenIn: address,
  tokenOut: address,
  amount: baseUnitAmount,
  tradeType: z.literal("EXACT_INPUT"),
  slippageBps: z.number().int().positive().optional(),
});

export const approvalRequestSchema = z.object({
  quoteId: z.string().min(1).max(100),
  walletAddress: address,
});

export const executeRequestSchema = z.object({
  quoteId: z.string().min(1).max(100),
  walletAddress: address,
  permitSignature: signature.optional(),
});

export const advanceRequestSchema = z.object({
  quoteId: z.string().min(1).max(100),
  swapId: z.string().min(1).max(100),
  completedStepId: z.string().max(100).optional(),
  transactionHash: hash.optional(),
  signature: signature.optional(),
});

export const submissionRequestSchema = z.object({
  actionId: z.string().min(1).max(100),
  chainId: z.number().int().positive(),
  transactionHash: hash,
});
