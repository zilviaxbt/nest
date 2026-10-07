import { describe, expect, it, vi } from "vitest";
import { permitFixture } from "../test-fixtures";
import type { TransactionStatusService } from "./transaction-status-service";
import { ChainedPlanService } from "./chained-plan-service";
import { SwapAnalyticsService } from "./swap-analytics-service";
import { InMemorySwapRepository } from "../stores/swap-repository";
import { makeTokenRef } from "../domain/token-ref";
import type {
  NormalizedPlanStep,
  SwapPlan,
  SwapProvider,
} from "../provider/swap-provider";
import type { StoredSwapQuote, SwapRecord } from "../domain/types";

/**
 * Characterization tests for the cross-chain (ETH → Robinhood) plan
 * orchestrator. Money-path invariants pinned here: the provider's ordered steps
 * are executed verbatim (payloads never rebuilt or mutated), the active step is
 * chosen from SERVER-side plan state (a client can never pick which step it
 * advances), a failing plan never surfaces a signable action, and completion is
 * only declared when every step is COMPLETE.
 */

const WALLET = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const TARGET = "0x02E5be68D46DAc0B524905bfF209cf47EE6dB2a9" as `0x${string}`;
const NATIVE = "0x0000000000000000000000000000000000000000" as `0x${string}`;
const TX_A = `0x${"ab".repeat(32)}` as `0x${string}`;
const TX_B = `0x${"cd".repeat(32)}` as `0x${string}`;

function tx(chainId = 1, data: `0x${string}` = "0xdeadbeef") {
  return { to: TARGET, data, value: "0", chainId };
}

const TYPED_DATA = permitFixture(NATIVE, "1000000000000000000", 1);

function makeStep(overrides: Partial<NormalizedPlanStep> = {}): NormalizedPlanStep {
  return {
    stepIndex: 0,
    stepType: "BRIDGE",
    method: "SEND_TX",
    payloadType: "TX",
    status: "AWAITING_ACTION",
    chainId: 1,
    transaction: tx(1),
    provider: "Across",
    ...overrides,
  };
}

function makePlan(steps: NormalizedPlanStep[], overrides: Partial<SwapPlan> = {}): SwapPlan {
  return { planId: "plan-1", status: "IN_PROGRESS", currentStepIndex: 0, steps, ...overrides };
}

function makeQuote(): StoredSwapQuote {
  const now = Date.now();
  return {
    id: "quote-1",
    provider: "UNISWAP",
    correlationId: "corr",
    walletAddress: WALLET,
    recipient: WALLET,
    tokenIn: makeTokenRef({ chainId: 1, address: NATIVE, symbol: "ETH", name: "Ether", decimals: 18 }),
    tokenOut: makeTokenRef({ chainId: 4663, address: NATIVE, symbol: "ETH", name: "Ether", decimals: 18 }),
    tokenInChainId: 1,
    tokenOutChainId: 4663,
    amountIn: "1000000000000000000",
    expectedAmountOut: "998000000000000000",
    tradeType: "EXACT_INPUT",
    slippageBps: 50,
    routeKind: "CHAINED",
    requiresPermitSignature: false,
    permitTypedData: null,
    permit2Disabled: true,
    // Cross-chain routes charge no Nest fee (see quote-service tests).
    feeMode: "NO_FEE",
    feeBps: 0,
    providerPayload: { routing: "CHAINED", quote: {} },
    createdAt: now,
    expiresAt: now + 30_000,
  };
}

function makeRecord(overrides: Partial<SwapRecord> = {}): SwapRecord {
  const now = Date.now();
  return {
    id: "swap-1",
    provider: "UNISWAP",
    quoteId: "quote-1",
    correlationId: "corr",
    walletAddress: WALLET,
    recipient: WALLET,
    tokenInChainId: 1,
    tokenOutChainId: 4663,
    tokenIn: NATIVE,
    tokenOut: NATIVE,
    quotedAmountIn: "1000000000000000000",
    quotedAmountOut: "998000000000000000",
    routeKind: "CROSS_CHAIN",
    feeMode: "NO_FEE",
    feeBps: 0,
    status: "SOURCE_TRANSACTION_SUBMITTED",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** Provider stub with only the plan hooks each test scripts. */
function providerWith(overrides: Partial<SwapProvider> = {}): SwapProvider {
  return {
    name: "UNISWAP",
    getQuote: async () => {
      throw new Error("unused");
    },
    getApprovalStatus: async () => {
      throw new Error("unused");
    },
    buildExecution: async () => {
      throw new Error("unused");
    },
    getStatus: async () => {
      throw new Error("unused");
    },
    ...overrides,
  } as SwapProvider;
}

function makeService(provider: SwapProvider, repo = new InMemorySwapRepository()) {
  const service = new ChainedPlanService({
    provider,
    swapRepository: repo,
    analytics: new SwapAnalyticsService(),
    txStatus: { verify: async () => ({ found: true, transactionFound: true, matchesAction: true, success: true, confirmed: true }) } as unknown as TransactionStatusService,
  });
  return { service, repo };
}

/** Shorthand: derive the action for a scripted plan through refresh(). */
async function deriveFor(plan: SwapPlan) {
  const { service } = makeService(providerWith({ getPlan: async () => plan }));
  return service.refresh(makeRecord({ providerPlanId: plan.planId }));
}

describe("ChainedPlanService.begin", () => {
  it("rejects providers without plan support instead of improvising a route", async () => {
    const { service } = makeService(providerWith());
    await expect(service.begin(makeQuote(), makeRecord())).rejects.toMatchObject({
      code: "UNSUPPORTED_ROUTE",
    });
  });

  it("persists the provider plan id and returns the first actionable step verbatim", async () => {
    const bridgeTx = tx(1);
    const plan = makePlan([
      makeStep({ stepIndex: 0, transaction: bridgeTx }),
      makeStep({ stepIndex: 1, stepType: "CLASSIC", status: "NOT_READY", chainId: 4663 }),
    ]);
    const createPlan = vi.fn(async () => plan);
    const { service, repo } = makeService(providerWith({ createPlan }));
    const record = makeRecord();
    await repo.create(record);

    const res = await service.begin(makeQuote(), record);

    expect(createPlan).toHaveBeenCalledWith({ quote: expect.objectContaining({ id: "quote-1" }) });
    // The plan handle survives a process restart via the repository.
    expect((await repo.get("swap-1"))?.providerPlanId).toBe("plan-1");
    expect(res.planId).toBe("plan-1");
    // CHARACTERIZATION: an AWAITING_ACTION bridge step reports
    // SOURCE_TRANSACTION_SUBMITTED even though the wallet has not sent anything
    // yet — the status names the phase, not what the user has done.
    expect(res.status).toBe("SOURCE_TRANSACTION_SUBMITTED");
    expect(res.action.kind).toBe("SEND_TRANSACTION");
    if (res.action.kind === "SEND_TRANSACTION") {
      expect(res.action.label).toBe("Bridge via Across");
      expect(res.action.chainId).toBe(1);
      // The provider's payload is handed to the wallet UNTOUCHED — same object,
      // no rebuilt to/data/value. Mutating it could misdirect funds.
      expect(res.action.transaction).toBe(bridgeTx);
    }
  });

  it("labels a non-bridge swap step and asks for the swap signature", async () => {
    const plan = makePlan([
      makeStep({ stepType: "CLASSIC", chainId: 4663, transaction: tx(4663), provider: undefined }),
    ]);
    const { service } = makeService(providerWith({ createPlan: async () => plan }));

    const res = await service.begin(makeQuote(), makeRecord());

    expect(res.status).toBe("AWAITING_SWAP_SIGNATURE");
    if (res.action.kind === "SEND_TRANSACTION") {
      expect(res.action.label).toBe("Confirm swap");
    }
  });
});

describe("ChainedPlanService action derivation (step ordering and terminal states)", () => {
  it("rejects an empty IN_PROGRESS plan", async () => {
    await expect(deriveFor(makePlan([]))).rejects.toMatchObject({ code: "PLAN_FAILED" });
  });
  it("rejects completion solely on the source chain", async () => {
    await expect(deriveFor(makePlan([makeStep({ status: "COMPLETE" })]))).rejects.toMatchObject({ code: "PLAN_FAILED" });
  });
  it("rejects a missing step chain that falls back to an unrelated transaction chain", async () => {
    await expect(deriveFor(makePlan([makeStep({ chainId: undefined, transaction: tx(42161) })]))).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
  });
  it("does not derive an expected chain from the transaction even when it is a quote chain", async () => {
    await expect(deriveFor(makePlan([makeStep({ chainId: undefined, transaction: tx(4663) })])))
      .rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
  });
  it("checks a chain-less step against its independent input chain", async () => {
    const result = await deriveFor(makePlan([makeStep({ chainId: undefined, tokenInChainId: 1 })]));
    expect(result.action).toMatchObject({ kind: "SEND_TRANSACTION", chainId: 1 });
    await expect(deriveFor(makePlan([makeStep({ chainId: undefined, tokenInChainId: 1, transaction: tx(4663) })])))
      .rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
  });
  it("acts on the FIRST awaiting step in provider order — later steps must wait", async () => {
    const res = await deriveFor(
      makePlan([
        makeStep({ stepIndex: 0, status: "COMPLETE" }),
        makeStep({ stepIndex: 1, stepType: "CLASSIC", chainId: 4663, transaction: tx(4663, "0x01") }),
        makeStep({ stepIndex: 2, stepType: "CLASSIC", chainId: 4663, transaction: tx(4663, "0x02") }),
      ])
    );

    expect(res.action.kind).toBe("SEND_TRANSACTION");
    if (res.action.kind === "SEND_TRANSACTION") {
      // Step 1's payload, not step 2's: ordering is the provider's, never ours.
      expect(res.action.transaction.data).toBe("0x01");
    }
  });

  it("refuses to surface ANY action once a step has errored — no partial execution", async () => {
    // An actionable step exists after the errored one; it must never reach the
    // wallet. The error check runs before the active-step scan.
    await expect(
      deriveFor(
        makePlan([
          makeStep({ stepIndex: 0, status: "STEP_ERROR" }),
          makeStep({ stepIndex: 1, stepType: "CLASSIC", chainId: 4663, transaction: tx(4663) }),
        ])
      )
    ).rejects.toMatchObject({
      code: "PLAN_FAILED",
      detail: { stepIndex: 0, stepType: "BRIDGE" },
    });
  });

  it("declares completion only when every step is COMPLETE", async () => {
    const res = await deriveFor(
      makePlan([
        makeStep({ stepIndex: 0, status: "COMPLETE" }),
        makeStep({ stepIndex: 1, stepType: "CLASSIC", status: "COMPLETE", chainId: 4663 }),
      ])
    );

    expect(res.status).toBe("DESTINATION_TRANSACTION_CONFIRMED");
    expect(res.action.kind).toBe("COMPLETE");
  });

  it("maps an in-progress bridge step to a WAIT_FOR_BRIDGE poll with its ETA", async () => {
    const res = await deriveFor(
      makePlan([
        makeStep({ stepIndex: 0, status: "IN_PROGRESS", estimatedSeconds: 120 }),
        makeStep({ stepIndex: 1, stepType: "CLASSIC", status: "NOT_READY" }),
      ])
    );

    expect(res.status).toBe("BRIDGE_PENDING");
    expect(res.action.kind).toBe("WAIT_FOR_BRIDGE");
    if (res.action.kind === "WAIT_FOR_BRIDGE") {
      expect(res.action.provider).toBe("Across");
      expect(res.action.estimatedSeconds).toBe(120);
    }
  });

  it("maps an in-progress non-bridge step to a WAIT_FOR_TRANSACTION poll on its chain", async () => {
    const res = await deriveFor(
      makePlan([makeStep({ stepType: "CLASSIC", status: "IN_PROGRESS", chainId: 4663 })])
    );

    expect(res.status).toBe("SOURCE_TRANSACTION_PENDING");
    expect(res.action.kind).toBe("WAIT_FOR_TRANSACTION");
    if (res.action.kind === "WAIT_FOR_TRANSACTION") {
      expect(res.action.chainId).toBe(4663);
    }
  });

  it("falls back to a chain-0 transaction wait when no step is active or in progress", async () => {
    // CHARACTERIZATION: a plan of only NOT_READY steps (nothing actionable,
    // nothing in flight, not complete) lands in the poll branch with no
    // in-progress step to describe, so the client is told to wait on chainId 0 —
    // a sentinel, not a real chain. Harmless (it is a wait, not a signable
    // action) but questionable as a client contract.
    const res = await deriveFor(
      makePlan([
        makeStep({ stepIndex: 0, status: "NOT_READY" }),
        makeStep({ stepIndex: 1, stepType: "CLASSIC", status: "NOT_READY" }),
      ])
    );

    expect(res.status).toBe("SOURCE_TRANSACTION_PENDING");
    expect(res.action.kind).toBe("WAIT_FOR_TRANSACTION");
    if (res.action.kind === "WAIT_FOR_TRANSACTION") {
      expect(res.action.chainId).toBe(0);
    }
  });

  it("fails the plan when the active SEND_TX step has no transaction payload", async () => {
    await expect(
      deriveFor(makePlan([makeStep({ transaction: undefined })]))
    ).rejects.toMatchObject({ code: "PLAN_FAILED" });
  });

  it("rejects a provider transaction bound to the wrong chain before it reaches the wallet", async () => {
    // Step says chain 1 but the payload targets 4663: validateWalletTransaction
    // must stop it — signing it would spend on an unexpected chain.
    await expect(
      deriveFor(makePlan([makeStep({ chainId: 1, transaction: tx(4663) })]))
    ).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
  });

  it("fails the plan when the active SIGN_MSG step has no typed data payload", async () => {
    await expect(
      deriveFor(
        makePlan([
          makeStep({ method: "SIGN_MSG", payloadType: "EIP_712", transaction: undefined, typedData: undefined }),
        ])
      )
    ).rejects.toMatchObject({ code: "PLAN_FAILED" });
  });

  it("derives the signature purpose from the step type", async () => {
    const signStep = (stepType: string) =>
      makePlan([
        makeStep({
          stepType,
          method: "SIGN_MSG",
          payloadType: "EIP_712",
          transaction: undefined,
          typedData: TYPED_DATA,
        }),
      ]);

    const permit = await deriveFor(signStep("PERMIT2_SIGNATURE"));
    expect(permit.status).toBe("AWAITING_PERMIT_SIGNATURE");
    if (permit.action.kind === "SIGN_TYPED_DATA") {
      expect(permit.action.purpose).toBe("PERMIT2");
      // The provider's typed data passes through verbatim, like transactions.
      expect(permit.action.typedData).toBe(TYPED_DATA);
    }

    await expect(deriveFor(signStep("UNISWAPX_ORDER"))).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
    await expect(deriveFor(signStep("SIGNED_SWAP"))).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
  });

  it("rejects plan step methods it does not understand (SEND_CALLS)", async () => {
    await expect(
      deriveFor(makePlan([makeStep({ method: "SEND_CALLS", payloadType: "EIP_5792" })]))
    ).rejects.toMatchObject({ code: "UNSUPPORTED_ROUTE" });
  });
});

describe("ChainedPlanService.advance", () => {
  it("retains a verified proof when a remote advance was accepted into a wait state before persistence failed", async () => {
    let remote = makePlan([makeStep()]);
    const advancePlan = vi.fn(async () => { remote = makePlan([makeStep({ status: "IN_PROGRESS" })]); return remote; });
    const { service, repo } = makeService(providerWith({ getPlan: async () => remote, advancePlan }));
    const record = makeRecord({ providerPlanId: "plan-1" });
    await repo.create(record);
    const issued = await service.refresh(record);
    const lastPersisted = structuredClone(record);
    vi.spyOn(repo, "update").mockRejectedValueOnce(new Error("write unavailable"));
    await expect(service.advance({ record, txHash: TX_A, actionId: issued.action.id })).rejects.toThrow("write unavailable");
    const recovered = await service.advance({ record: lastPersisted, txHash: TX_A, actionId: issued.action.id });
    expect(recovered.action.kind).toBe("WAIT_FOR_BRIDGE");
    expect(lastPersisted.sourceTransactionHash).toBe(TX_A);
    expect(lastPersisted.acceptedPlanActions?.[issued.action.id]).toBe(TX_A);
    expect(advancePlan).toHaveBeenCalledTimes(1);
  });
  it("recovers a remotely accepted proof after a local write fails, even if refresh issued the next step", async () => {
    const initial = makePlan([makeStep(), makeStep({ stepIndex: 1, chainId: 4663, transaction: tx(4663), status: "NOT_READY" })]);
    const next = makePlan([makeStep({ status: "COMPLETE" }), makeStep({ stepIndex: 1, chainId: 4663, transaction: tx(4663) })]);
    let remote = initial;
    const advancePlan = vi.fn(async () => { remote = next; return remote; });
    const { service, repo } = makeService(providerWith({ getPlan: async () => remote, advancePlan }));
    const record = makeRecord({ providerPlanId: "plan-1" });
    await repo.create(record);
    const issued = await service.refresh(record);
    const lastPersisted = structuredClone(record);
    vi.spyOn(repo, "update").mockRejectedValueOnce(new Error("write unavailable"));
    await expect(service.advance({ record, txHash: TX_A, actionId: issued.action.id })).rejects.toThrow("write unavailable");
    await service.refresh(lastPersisted);
    expect(lastPersisted.issuedAction?.id).toBe("plan-1:1");
    const recovered = await service.advance({ record: lastPersisted, txHash: TX_A, actionId: issued.action.id });
    expect(recovered.action).toMatchObject({ id: "plan-1:1", kind: "SEND_TRANSACTION", chainId: 4663 });
    expect(lastPersisted.sourceTransactionHash).toBe(TX_A);
    expect(advancePlan).toHaveBeenCalledTimes(1);
  });
  it("retries an accepted proof idempotently while the provider still reports the step awaiting", async () => {
    const current = makePlan([makeStep()]);
    const advancePlan = vi.fn(async () => current);
    const { service, repo } = makeService(providerWith({ getPlan: async () => current, advancePlan }));
    const record = makeRecord({ providerPlanId: current.planId });
    await repo.create(record);
    const issued = await service.refresh(record);
    const first = await service.advance({ record, txHash: TX_A, actionId: issued.action.id });
    expect(first.action.kind).toBe("WAIT_FOR_TRANSACTION");
    const retry = await service.advance({ record, txHash: TX_A, actionId: issued.action.id });
    expect(retry.action.kind).toBe("WAIT_FOR_TRANSACTION");
    expect((await service.refresh(record)).action.kind).toBe("WAIT_FOR_TRANSACTION");
    expect(advancePlan).toHaveBeenCalledTimes(1);
    expect(record.sourceTransactionHash).toBe(TX_A);
    expect(record.destinationTransactionHash).toBeUndefined();
  });
  it("requires a transaction hash or signature as proof", async () => {
    const getPlan = vi.fn();
    const { service } = makeService(
      providerWith({ getPlan, advancePlan: vi.fn() })
    );

    await expect(
      service.advance({ record: makeRecord({ providerPlanId: "plan-1" }) })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(getPlan).not.toHaveBeenCalled();
  });

  it("fails when the record has no active plan", async () => {
    const { service } = makeService(providerWith({ getPlan: vi.fn(), advancePlan: vi.fn() }));

    await expect(
      service.advance({ record: makeRecord(), txHash: TX_A })
    ).rejects.toMatchObject({ code: "PLAN_FAILED" });
  });

  it("advances the step the SERVER says is active and records the hashes", async () => {
    const current = makePlan([
      makeStep({ stepIndex: 0, status: "COMPLETE" }),
      makeStep({ stepIndex: 2, stepType: "CLASSIC", chainId: 4663, transaction: tx(4663) }),
    ]);
    const done = makePlan([
      makeStep({ stepIndex: 0, status: "COMPLETE" }),
      makeStep({ stepIndex: 2, stepType: "CLASSIC", status: "COMPLETE", chainId: 4663 }),
    ]);
    const advancePlan = vi.fn(async () => done);
    const { service, repo } = makeService(
      providerWith({ getPlan: async () => current, advancePlan })
    );
    const record = makeRecord({ providerPlanId: "plan-1" });
    await repo.create(record);

    await service.refresh(record);
    const res = await service.advance({ record, txHash: TX_A, actionId: record.issuedAction?.id });

    // The step index came from server-side plan state — a client-supplied index
    // is never trusted (advance() does not even accept one).
    expect(advancePlan).toHaveBeenCalledWith({
      planId: "plan-1",
      stepIndex: 2,
      txHash: TX_A,
      signature: undefined,
    });
    expect(res.status).toBe("DESTINATION_TRANSACTION_CONFIRMED");
    // Destination transactions cannot fill the source-chain hash slot.
    expect(record.sourceTransactionHash).toBeUndefined();
    expect(record.destinationTransactionHash).toBe(TX_A);
    expect((await repo.get("swap-1"))?.destinationTransactionHash).toBe(TX_A);
  });

  it("keeps the first source hash and overwrites the destination hash on later advances", async () => {
    const current = makePlan([
      makeStep({ stepIndex: 1, stepType: "CLASSIC", chainId: 4663, transaction: tx(4663) }),
    ]);
    const done = makePlan([makeStep({ stepIndex: 1, stepType: "CLASSIC", status: "COMPLETE", chainId: 4663 })]);
    const { service } = makeService(
      providerWith({ getPlan: async () => current, advancePlan: async () => done })
    );
    const record = makeRecord({ providerPlanId: "plan-1", sourceTransactionHash: TX_A });

    await service.refresh(record);
    await service.advance({ record, txHash: TX_B, actionId: record.issuedAction?.id });

    // ??= preserves the original source hash; the latest hash becomes the
    // destination hash.
    expect(record.sourceTransactionHash).toBe(TX_A);
    expect(record.destinationTransactionHash).toBe(TX_B);
  });

  it("returns the derived state without advancing when no step awaits action", async () => {
    const settled = makePlan([
      makeStep({ stepIndex: 0, status: "COMPLETE" }),
      makeStep({ stepIndex: 1, stepType: "CLASSIC", status: "COMPLETE", chainId: 4663 }),
    ]);
    const advancePlan = vi.fn();
    const { service } = makeService(
      providerWith({ getPlan: async () => settled, advancePlan })
    );
    const record = makeRecord({ providerPlanId: "plan-1" });

    const res = await service.advance({ record, txHash: TX_A });

    // A duplicate/late client proof cannot double-advance a finished plan.
    expect(advancePlan).not.toHaveBeenCalled();
    expect(res.status).toBe("DESTINATION_TRANSACTION_CONFIRMED");
    // The stray hash is not written onto the record either.
    expect(record.destinationTransactionHash).toBeUndefined();
  });
});

describe("ChainedPlanService.refresh", () => {
  it("fails when the record has no active plan", async () => {
    const { service } = makeService(providerWith({ getPlan: vi.fn() }));
    await expect(service.refresh(makeRecord())).rejects.toMatchObject({ code: "PLAN_FAILED" });
  });

  it("re-derives the current action from provider plan state", async () => {
    const plan = makePlan([makeStep({ stepIndex: 0, transaction: tx(1) })]);
    const { service } = makeService(providerWith({ getPlan: async () => plan }));

    const res = await service.refresh(makeRecord({ providerPlanId: "plan-1" }));

    expect(res.planId).toBe("plan-1");
    expect(res.action.kind).toBe("SEND_TRANSACTION");
  });
});
