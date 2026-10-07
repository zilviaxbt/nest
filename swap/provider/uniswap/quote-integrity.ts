import { SwapError } from "../../domain/errors";
import type { ResolvedFeePolicy } from "../../domain/fee-policy";
import { normalizeTokenAddress } from "../../domain/native-token";
import type { RawQuoteResponse } from "./uniswap-schemas";

export function validateQuoteEcho(
  parsed: RawQuoteResponse,
  expected: { tokenIn: string; tokenOut: string; amount: string; sourceChainId: number;
    destinationChainId: number; recipient: string; fee: ResolvedFeePolicy },
): { amountOut: string; feeAmount?: string } {
  const q = parsed.quote;
  const fail = (): never => { throw new SwapError("QUOTE_MISMATCH", "Provider quote does not match the requested trade and fee."); };
  const sameToken = (a: unknown, b: string) => typeof a === "string" &&
    normalizeTokenAddress(a).toLowerCase() === normalizeTokenAddress(b).toLowerCase();
  if (!sameToken(q.input?.token, expected.tokenIn) || q.input?.amount !== expected.amount ||
      !sameToken(q.output?.token, expected.tokenOut) ||
      (q.tokenInChainId !== undefined && q.tokenInChainId !== expected.sourceChainId) ||
      (q.tokenOutChainId !== undefined && q.tokenOutChainId !== expected.destinationChainId)) fail();
  const outputs = q.aggregatedOutputs ?? [];
  const fees = outputs.filter((o) => o.fee === "INTEGRATOR");
  const walletOutputs = outputs.filter((o) => !o.fee);
  for (const o of outputs) {
    if (!sameToken(o.token, expected.tokenOut) || !o.amount || !/^\d+$/.test(o.amount)) fail();
    if (o.fee === "INTEGRATOR") {
      if (!expected.fee.recipient || o.recipient?.toLowerCase() !== expected.fee.recipient.toLowerCase()) fail();
    } else if (o.fee || o.recipient?.toLowerCase() !== expected.recipient.toLowerCase()) fail();
  }
  if (q.output?.recipient && q.output.recipient.toLowerCase() !== expected.recipient.toLowerCase()) fail();
  if (walletOutputs.length === 0 && q.output?.recipient?.toLowerCase() !== expected.recipient.toLowerCase()) fail();
  const amountOut = walletOutputs.length > 0
    ? walletOutputs.reduce((n, o) => n + BigInt(o.amount!), 0n).toString()
    : q.output?.amount;
  if (!amountOut || !/^\d+$/.test(amountOut) || BigInt(amountOut) <= 0n) fail();
  const feeAmount = fees.reduce((n, o) => n + BigInt(o.amount!), 0n);
  for (const minimum of [q.minAmountOut, q.minimumAmountOut]) {
    if (minimum !== undefined && (!/^\d+$/.test(minimum) || BigInt(minimum) > BigInt(amountOut!))) fail();
  }
  if (expected.fee.mode === "NO_FEE" || expected.fee.bps === 0) {
    if (feeAmount !== 0n || BigInt(q.portionAmount ?? "0") !== 0n || (q.portionBips ?? 0) !== 0) fail();
    return { amountOut: amountOut! };
  }
  if (!fees.length || !walletOutputs.length ||
      (q.portionBips !== undefined && q.portionBips !== expected.fee.bps)) fail();
  const gross = BigInt(amountOut!) + feeAmount;
  const expectedFee = gross * BigInt(expected.fee.bps) / 10000n;
  if (feeAmount !== expectedFee) fail();
  if (q.portionAmount !== undefined && BigInt(q.portionAmount) !== feeAmount) fail();
  return { amountOut: amountOut!, feeAmount: feeAmount.toString() };
}
