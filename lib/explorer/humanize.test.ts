import { describe, expect, it } from "vitest";
import {
  humanizeTx,
  summarizeAssetLegs,
  type HumanizeTransfer,
  type HumanizeTxInput,
} from "./humanize";

const SENDER = "0x1111111111111111111111111111111111111111";
const ROUTER = "0x2222222222222222222222222222222222222222";
const POOL = "0x3333333333333333333333333333333333333333";
const POOL2 = "0x7777777777777777777777777777777777777777";
const RECIPIENT = "0x4444444444444444444444444444444444444444";
const USDC = "0x5555555555555555555555555555555555555555";
const NEST = "0x6666666666666666666666666666666666666666";
const ZERO = "0x0000000000000000000000000000000000000000";
const DEPLOYED = "0x8888888888888888888888888888888888888888";

function tx(over: Partial<HumanizeTxInput> = {}): HumanizeTxInput {
  return { from: SENDER, to: ROUTER, value: "0", status: 1, tokenTransfers: [], ...over };
}

function transfer(over: Partial<HumanizeTransfer> = {}): HumanizeTransfer {
  return {
    from: SENDER,
    to: RECIPIENT,
    token: USDC,
    amount: "250000000", // 250 USDC
    decimals: 6,
    symbol: "USDC",
    isMint: false,
    isBurn: false,
    ...over,
  };
}

describe("humanizeTx — table of shapes", () => {
  const cases: Array<{ name: string; input: HumanizeTxInput; kind: string; text: string }> = [
    {
      name: "single token send",
      input: tx({ tokenTransfers: [transfer()] }),
      kind: "send",
      text: "Sent 250 USDC to 0x4444…4444",
    },
    {
      name: "single token receive",
      input: tx({ tokenTransfers: [transfer({ from: RECIPIENT, to: SENDER })] }),
      kind: "receive",
      text: "Received 250 USDC from 0x4444…4444",
    },
    {
      name: "token-for-token swap",
      input: tx({
        tokenTransfers: [
          transfer({ from: SENDER, to: POOL }),
          transfer({ from: POOL, to: SENDER, token: NEST, symbol: "NEST", decimals: 18, amount: "4300000000000000000000" }),
        ],
      }),
      kind: "swap",
      text: "Swapped 250 USDC for 4,300 NEST",
    },
    {
      name: "native-for-token swap (buy)",
      input: tx({
        value: "1200000000000000000", // 1.2 ETH
        tokenTransfers: [
          transfer({ from: POOL, to: SENDER, token: NEST, symbol: "NEST", decimals: 18, amount: "4300000000000000000000" }),
        ],
      }),
      kind: "swap",
      text: "Swapped 1.2 ETH for 4,300 NEST",
    },
    {
      name: "multi-hop swap aggregates same-asset legs",
      input: tx({
        tokenTransfers: [
          transfer({ from: SENDER, to: POOL, amount: "100000000" }),
          transfer({ from: SENDER, to: POOL2, amount: "150000000" }),
          transfer({ from: POOL, to: POOL2, token: NEST, symbol: "NEST", decimals: 18, amount: "1000000000000000000" }),
          transfer({ from: POOL2, to: SENDER, token: NEST, symbol: "NEST", decimals: 18, amount: "4300000000000000000000" }),
        ],
      }),
      kind: "swap",
      text: "Swapped 250 USDC for 4,300 NEST",
    },
    {
      name: "approve with a labeled token",
      input: tx({ methodName: "approve", toName: "WETH" }),
      kind: "approve",
      text: "Approved WETH for spending",
    },
    {
      name: "approve without a label falls back to the address prefix",
      input: tx({ methodName: "approve" }),
      kind: "approve",
      text: "Approved 0x2222…2222 for spending",
    },
    {
      name: "contract deployment with a known address",
      input: tx({ to: null, createdContract: DEPLOYED, category: "CONTRACT_CREATION" }),
      kind: "deploy",
      text: "Deployed a contract at 0x8888…8888",
    },
    {
      name: "contract deployment via category only",
      input: tx({ to: null, category: "CONTRACT_CREATION" }),
      kind: "deploy",
      text: "Deployed a contract",
    },
    {
      name: "plain method call",
      input: tx({ methodName: "mint" }),
      kind: "call",
      text: "Called mint() on 0x2222…2222",
    },
    {
      name: "method call names the labeled target",
      input: tx({ methodName: "mint", toName: "NEST Token" }),
      kind: "call",
      text: "Called mint() on NEST Token",
    },
    {
      name: "payable method call states the value sent",
      input: tx({ methodName: "deposit", value: "1500000000000000000" }),
      kind: "call",
      text: "Called deposit() on 0x2222…2222, sending 1.5 ETH",
    },
    {
      name: "plain native transfer",
      input: tx({ to: RECIPIENT, value: "1500000000000000000", category: "NATIVE_TRANSFER" }),
      kind: "native",
      text: "Sent 1.5 ETH to 0x4444…4444",
    },
    {
      name: "mint to the sender",
      input: tx({ tokenTransfers: [transfer({ from: ZERO, to: SENDER, amount: "1000000000", isMint: true })] }),
      kind: "mint",
      text: "Minted 1,000 USDC",
    },
    {
      name: "burn from the sender",
      input: tx({ tokenTransfers: [transfer({ from: SENDER, to: ZERO, amount: "1000000000", isBurn: true })] }),
      kind: "burn",
      text: "Burned 1,000 USDC",
    },
    {
      name: "third-party transfer (operator tx) keeps the real endpoints",
      input: tx({
        methodName: "transferFrom",
        tokenTransfers: [transfer({ from: RECIPIENT, to: POOL })],
      }),
      kind: "transfer",
      text: "Transferred 250 USDC from 0x4444…4444 to 0x3333…3333",
    },
    {
      name: "method call with unclassifiable transfers appends the count",
      input: tx({
        methodName: "addLiquidity",
        tokenTransfers: [
          transfer({ from: SENDER, to: POOL }),
          transfer({ from: SENDER, to: POOL, token: NEST, symbol: "NEST", decimals: 18, amount: "1000000000000000000" }),
        ],
      }),
      kind: "call",
      text: "Called addLiquidity() on 0x2222…2222 (2 token transfers)",
    },
    {
      name: "transfers that never touch the sender stay generic",
      input: tx({
        tokenTransfers: [
          transfer({ from: RECIPIENT, to: POOL }),
          transfer({ from: POOL, to: POOL2 }),
          transfer({ from: POOL2, to: RECIPIENT }),
        ],
      }),
      kind: "generic",
      text: "Contract interaction with 3 token transfers",
    },
    {
      name: "empty tx falls back to the generic sentence",
      input: tx(),
      kind: "generic",
      text: "Contract interaction",
    },
  ];

  it.each(cases)("$name", ({ input, kind, text }) => {
    const out = humanizeTx(input);
    expect(out.text).toBe(text);
    expect(out.kind).toBe(kind);
  });
});

describe("humanizeTx — decimals formatting", () => {
  it("scales by token decimals and trims to 4 fraction digits", () => {
    const out = humanizeTx(tx({ tokenTransfers: [transfer({ amount: "1234567" })] }));
    expect(out.text).toBe("Sent 1.2346 USDC to 0x4444…4444");
  });

  it("groups thousands on 18-decimal amounts", () => {
    const out = humanizeTx(
      tx({ tokenTransfers: [transfer({ token: NEST, symbol: "NEST", decimals: 18, amount: "4300000000000000000000" })] }),
    );
    expect(out.text).toBe("Sent 4,300 NEST to 0x4444…4444");
  });
});

describe("humanizeTx — never fabricates", () => {
  it("uses the token address prefix when the symbol is missing", () => {
    const out = humanizeTx(tx({ tokenTransfers: [transfer({ symbol: null })] }));
    expect(out.text).toBe("Sent 250 0x5555…5555 to 0x4444…4444");
  });

  it("treats a whitespace-only symbol as missing", () => {
    const out = humanizeTx(tx({ tokenTransfers: [transfer({ symbol: "  " })] }));
    expect(out.text).toBe("Sent 250 0x5555…5555 to 0x4444…4444");
  });

  it("does not call a swap when an amount is unparseable", () => {
    const out = humanizeTx(
      tx({
        tokenTransfers: [
          transfer({ from: SENDER, to: POOL, amount: "not-a-number" }),
          transfer({ from: POOL, to: SENDER, token: NEST, symbol: "NEST", decimals: 18, amount: "1000000000000000000" }),
        ],
      }),
    );
    expect(out.kind).toBe("generic");
    expect(out.text).toBe("Contract interaction with 2 token transfers");
  });

  it("does not call a same-asset round trip a swap", () => {
    const out = humanizeTx(
      tx({
        tokenTransfers: [
          transfer({ from: SENDER, to: POOL, amount: "100000000" }),
          transfer({ from: POOL, to: SENDER, amount: "99000000" }),
        ],
      }),
    );
    expect(out.kind).toBe("generic");
  });
});

describe("humanizeTx — failed transactions never claim completed movement", () => {
  it("describes a failed call as a call, ignoring value", () => {
    const out = humanizeTx(tx({ status: 0, methodName: "swapExactTokensForTokens", value: "1000000000000000000" }));
    expect(out.text).toBe("Called swapExactTokensForTokens() on 0x2222…2222");
  });

  it("phrases a failed native send as attempted", () => {
    const out = humanizeTx(tx({ status: 0, to: RECIPIENT, value: "1500000000000000000" }));
    expect(out.text).toBe("Attempted to send 1.5 ETH to 0x4444…4444");
  });

  it("falls back to generic when nothing else is known", () => {
    const out = humanizeTx(tx({ status: 0 }));
    expect(out.text).toBe("Contract interaction");
  });
});

describe("humanizeTx — pending and custom native symbol", () => {
  it("still describes a pending call (status null)", () => {
    const out = humanizeTx(tx({ status: null, methodName: "mint" }));
    expect(out.text).toBe("Called mint() on 0x2222…2222");
  });

  it("uses the provided native symbol", () => {
    const out = humanizeTx(
      tx({ to: RECIPIENT, value: "1500000000000000000", nativeSymbol: "RH", category: "NATIVE_TRANSFER" }),
    );
    expect(out.text).toBe("Sent 1.5 RH to 0x4444…4444");
  });
});

describe("summarizeAssetLegs", () => {
  it("returns out then in legs for a swap, native leg with a null token", () => {
    const { legs, otherTransferCount } = summarizeAssetLegs(
      tx({
        value: "1200000000000000000",
        tokenTransfers: [
          transfer({ from: POOL, to: SENDER, token: NEST, symbol: "NEST", decimals: 18, amount: "4300000000000000000000" }),
        ],
      }),
    );
    expect(legs).toEqual([
      { direction: "out", amountText: "1.2", symbol: "ETH", token: null },
      { direction: "in", amountText: "4,300", symbol: "NEST", token: NEST },
    ]);
    expect(otherTransferCount).toBe(0);
  });

  it("aggregates repeated legs of the same token", () => {
    const { legs } = summarizeAssetLegs(
      tx({
        tokenTransfers: [
          transfer({ from: SENDER, to: POOL, amount: "100000000" }),
          transfer({ from: SENDER, to: POOL2, amount: "150000000" }),
        ],
      }),
    );
    expect(legs).toEqual([{ direction: "out", amountText: "250", symbol: "USDC", token: USDC }]);
  });

  it("counts transfers that do not touch the sender instead of inventing a direction", () => {
    const { legs, otherTransferCount } = summarizeAssetLegs(
      tx({ tokenTransfers: [transfer({ from: RECIPIENT, to: POOL })] }),
    );
    expect(legs).toEqual([]);
    expect(otherTransferCount).toBe(1);
  });

  it("shows no legs for a failed transaction — nothing moved", () => {
    const { legs, otherTransferCount } = summarizeAssetLegs(
      tx({ status: 0, value: "1200000000000000000", tokenTransfers: [transfer()] }),
    );
    expect(legs).toEqual([]);
    expect(otherTransferCount).toBe(1);
  });

  it("returns no legs when an amount is unparseable rather than a partial sum", () => {
    const { legs } = summarizeAssetLegs(
      tx({
        tokenTransfers: [
          transfer({ amount: "garbage" }),
          transfer({ from: POOL, to: SENDER, token: NEST, symbol: "NEST", decimals: 18, amount: "1000000000000000000" }),
        ],
      }),
    );
    expect(legs).toEqual([]);
  });
});
