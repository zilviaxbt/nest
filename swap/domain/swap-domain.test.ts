import { afterEach, describe, expect, it } from "vitest";
import {
  ETHEREUM_CHAIN_ID,
  ROBINHOOD_CHAIN_ID,
  chainName,
  isSupportedChainId,
  publicSupportedChains,
} from "./chains";
import {
  NATIVE_TOKEN_ADDRESS,
  isNativeAddress,
  normalizeTokenAddress,
} from "./native-token";
import {
  executionKindFromRouting,
  isChainedRouting,
  isUniswapXRouting,
  routeKindFrom,
} from "./route-kind";
import { assertTransition, canTransition, isTerminal } from "./swap-status";
import { resolveFeePolicy, assertFeeIntegrity, bpsToPercentString } from "./fee-policy";
import { resetSwapConfigCache } from "../config/swap-config";

describe("chain allowlist", () => {
  it("accepts only Ethereum and Robinhood Chain", () => {
    expect(isSupportedChainId(ETHEREUM_CHAIN_ID)).toBe(true);
    expect(isSupportedChainId(ROBINHOOD_CHAIN_ID)).toBe(true);
    expect(isSupportedChainId(137)).toBe(false);
    expect(isSupportedChainId(8453)).toBe(false);
    expect(isSupportedChainId(0)).toBe(false);
  });

  it("names known chains and falls back for unknown", () => {
    expect(chainName(1)).toBe("Ethereum");
    expect(chainName(4663)).toBe("Robinhood Chain");
    expect(chainName(999)).toBe("Chain 999");
  });

  it("exposes exactly the two public chains", () => {
    expect(publicSupportedChains()).toEqual([
      { chainId: 1, name: "Ethereum" },
      { chainId: 4663, name: "Robinhood Chain" },
    ]);
  });
});

describe("native token normalization", () => {
  it("detects native ETH regardless of case/whitespace", () => {
    expect(isNativeAddress(NATIVE_TOKEN_ADDRESS)).toBe(true);
    expect(isNativeAddress("  0x0000000000000000000000000000000000000000 ")).toBe(true);
    expect(isNativeAddress("0x0000000000000000000000000000000000000001")).toBe(false);
  });

  it("checksums valid addresses and rejects malformed ones", () => {
    expect(normalizeTokenAddress("0xdac17f958d2ee523a2206206994597c13d831ec7")).toBe(
      "0xdAC17F958D2ee523a2206206994597C13D831ec7"
    );
    expect(() => normalizeTokenAddress("0x1234")).toThrow(/Invalid token address/);
  });
});

describe("route kind mapping", () => {
  it("classifies UniswapX routings", () => {
    expect(isUniswapXRouting("DUTCH_V2")).toBe(true);
    expect(isUniswapXRouting("DUTCH_V3")).toBe(true);
    expect(isUniswapXRouting("PRIORITY")).toBe(true);
    expect(isUniswapXRouting("CLASSIC")).toBe(false);
  });

  it("maps routing to execution kind", () => {
    expect(executionKindFromRouting("CLASSIC")).toBe("CLASSIC");
    expect(executionKindFromRouting("WRAP")).toBe("CLASSIC");
    expect(executionKindFromRouting("DUTCH_V2")).toBe("UNISWAPX");
    expect(executionKindFromRouting("CHAINED")).toBe("CHAINED");
    expect(isChainedRouting("CHAINED")).toBe(true);
  });

  it("derives user-facing route kind (cross-chain wins over wrap)", () => {
    expect(routeKindFrom({ routing: "CLASSIC", sourceChainId: 4663, destinationChainId: 4663 })).toBe("SAME_CHAIN");
    expect(routeKindFrom({ routing: "WRAP", sourceChainId: 4663, destinationChainId: 4663 })).toBe("WRAP");
    expect(routeKindFrom({ routing: "UNWRAP", sourceChainId: 4663, destinationChainId: 4663 })).toBe("UNWRAP");
    expect(routeKindFrom({ routing: "WRAP", sourceChainId: 1, destinationChainId: 4663 })).toBe("CROSS_CHAIN");
  });
});

describe("status state machine", () => {
  it("allows only declared transitions", () => {
    expect(canTransition("QUOTE_READY", "AWAITING_SWAP_SIGNATURE")).toBe(true);
    expect(canTransition("QUOTE_READY", "COMPLETED")).toBe(false);
    expect(canTransition("SOURCE_TRANSACTION_CONFIRMED", "BRIDGE_PENDING")).toBe(true);
    // Same-chain classic swaps settle from submitted/pending without an
    // intermediate confirmed hop — reconciliation jumps straight to COMPLETED.
    expect(canTransition("SOURCE_TRANSACTION_SUBMITTED", "COMPLETED")).toBe(true);
    expect(canTransition("SOURCE_TRANSACTION_PENDING", "COMPLETED")).toBe(true);
    expect(canTransition("COMPLETED", "FAILED")).toBe(false);
  });

  it("treats identity transitions as valid", () => {
    expect(canTransition("BRIDGE_PENDING", "BRIDGE_PENDING")).toBe(true);
  });

  it("marks terminal states", () => {
    expect(isTerminal("COMPLETED")).toBe(true);
    expect(isTerminal("FAILED")).toBe(true);
    expect(isTerminal("QUOTE_EXPIRED")).toBe(true);
    expect(isTerminal("QUOTE_READY")).toBe(false);
  });

  it("throws on an illegal transition", () => {
    expect(() => assertTransition("COMPLETED", "QUOTE_READY")).toThrow(/Illegal swap status transition/);
  });
});

describe("fee policy (server-controlled, tiered)", () => {
  const treasury = "0x1111111111111111111111111111111111111111";
  // Ladder (code constant): Tier1 30bps, Tier2 25, Tier3 20, Tier4 15, Tier5 10.
  const BASE_BPS = 30;
  const TOP_BPS = 10;

  afterEach(() => {
    resetSwapConfigCache();
    delete process.env.NEST_TREASURY_ADDRESS;
  });

  function configure(withTreasury: boolean) {
    resetSwapConfigCache();
    if (withTreasury) process.env.NEST_TREASURY_ADDRESS = treasury;
    else delete process.env.NEST_TREASURY_ADDRESS;
  }

  it("applies the base (Tier 1) integrator fee for classic routes when a treasury is set", () => {
    configure(true);
    const policy = resolveFeePolicy("CLASSIC");
    expect(policy.mode).toBe("UNISWAP_INTEGRATOR_FEE");
    expect(policy.bps).toBe(BASE_BPS);
    expect(policy.recipient?.toLowerCase()).toBe(treasury);
  });

  it("applies a discounted tier fee when passed a valid ladder bps", () => {
    configure(true);
    expect(resolveFeePolicy("CLASSIC", TOP_BPS).bps).toBe(TOP_BPS);
  });

  it("clamps an unknown fee bps to the base fee", () => {
    configure(true);
    // 7 bps is not a configured tier — must never be trusted.
    expect(resolveFeePolicy("CLASSIC", 7).bps).toBe(BASE_BPS);
  });

  it("uses NO_FEE for chained routes even with a treasury configured", () => {
    configure(true);
    expect(resolveFeePolicy("CHAINED", TOP_BPS)).toEqual({ mode: "NO_FEE", bps: 0 });
  });

  it("uses NO_FEE when no treasury is configured", () => {
    configure(false);
    expect(resolveFeePolicy("CLASSIC")).toEqual({ mode: "NO_FEE", bps: 0 });
  });

  it("formats bps as a percent string", () => {
    expect(bpsToPercentString(15)).toBe("0.15");
    expect(bpsToPercentString(50)).toBe("0.50");
  });

  it("accepts any configured tier at execution but rejects unknown fees", () => {
    configure(true);
    // Any tier in the ladder is acceptable.
    for (const bps of [30, 25, 20, 15, 10]) {
      expect(() =>
        assertFeeIntegrity(
          { feeMode: "UNISWAP_INTEGRATOR_FEE", feeBps: bps, feeRecipient: treasury },
          "CLASSIC"
        )
      ).not.toThrow();
    }
    // A bps not in the ladder is rejected.
    expect(() =>
      assertFeeIntegrity(
        { feeMode: "UNISWAP_INTEGRATOR_FEE", feeBps: 7, feeRecipient: treasury },
        "CLASSIC"
      )
    ).toThrow();
    // A different recipient is rejected.
    expect(() =>
      assertFeeIntegrity(
        { feeMode: "UNISWAP_INTEGRATOR_FEE", feeBps: 15, feeRecipient: "0x2222222222222222222222222222222222222222" },
        "CLASSIC"
      )
    ).toThrow();
  });
});
