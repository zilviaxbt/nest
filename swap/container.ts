import { isRedisConfigured } from "@/lib/redis";
import { getSwapProvider } from "./provider/provider-factory";
import type { SwapProvider } from "./provider/swap-provider";
import { InMemoryQuoteStore, type QuoteStore } from "./stores/quote-store";
import { RedisQuoteStore } from "./stores/redis-quote-store";
import { RedisSwapRepository } from "./stores/redis-swap-repository";
import { InMemorySwapRepository, type SwapRepository } from "./stores/swap-repository";
import { ApprovalService } from "./services/approval-service";
import { ChainedPlanService } from "./services/chained-plan-service";
import { ExecutionService } from "./services/execution-service";
import { FeeTierService } from "./services/fee-tier-service";
import { NestHoldingsService } from "./services/nest-holdings-service";
import { QuoteService } from "./services/quote-service";
import { ReconciliationService } from "./services/reconciliation-service";
import { SwapAnalyticsService } from "./services/swap-analytics-service";
import { SwapService } from "./services/swap-service";
import { TokenResolver } from "./services/token-resolver";
import { TransactionStatusService } from "./services/transaction-status-service";

export interface SwapServices {
  provider: SwapProvider;
  quoteStore: QuoteStore;
  swapRepository: SwapRepository;
  analytics: SwapAnalyticsService;
  swapService: SwapService;
  reconciliation: ReconciliationService;
  feeTier: FeeTierService;
}

/**
 * Composition root for the swap domain. Storage is Redis when REDIS_URL is set
 * and in-memory otherwise, chosen here so services and routes never know which.
 */
export interface SwapContainerOverrides {
  provider?: SwapProvider;
  quoteStore?: QuoteStore;
  swapRepository?: SwapRepository;
}

/**
 * The in-memory stores hold cross-request state (short-lived quotes, swap
 * records) and MUST be a single instance shared by every API route. In dev (and
 * across HMR), route handlers are bundled into separate module graphs, so a
 * plain module-level `let` would give each route its own store — causing quotes
 * written by /api/swap/quote to be invisible to /approval and /execute ("Quote
 * not found"). Anchoring only the STORES on globalThis keeps one instance per
 * process while still rebuilding the (stateless) services + provider on each
 * call, so provider/service logic changes take effect under HMR. Redis-backed
 * storage is process-external and unaffected.
 */
const SWAP_STORES_KEY = Symbol.for("nest.swap.stores");

interface SharedStores {
  quoteStore: QuoteStore;
  swapRepository: SwapRepository;
  /** Holds per-wallet $NEST holding caches, so the TTL survives across requests. */
  holdings: NestHoldingsService;
}

type SwapGlobal = typeof globalThis & { [SWAP_STORES_KEY]?: SharedStores | null };

function createQuoteStore(): QuoteStore {
  // Multi-instance: Redis so /quote and /execute share state across workers.
  if (isRedisConfigured()) return new RedisQuoteStore();
  return new InMemoryQuoteStore();
}

function createSwapRepository(): SwapRepository {
  // Swap history is the one piece of swap state that must survive the process:
  // in memory, a restart or redeploy destroys the record of every in-flight
  // swap, and a second replica never sees it at all.
  if (isRedisConfigured()) return new RedisSwapRepository();
  return new InMemorySwapRepository();
}

function getSharedStores(): SharedStores {
  const g = globalThis as SwapGlobal;
  if (!g[SWAP_STORES_KEY]) {
    g[SWAP_STORES_KEY] = {
      quoteStore: createQuoteStore(),
      swapRepository: createSwapRepository(),
      holdings: new NestHoldingsService(),
    };
  }
  return g[SWAP_STORES_KEY];
}

export function buildSwapServices(overrides: SwapContainerOverrides = {}): SwapServices {
  const shared = getSharedStores();
  const provider = overrides.provider ?? getSwapProvider();
  const quoteStore = overrides.quoteStore ?? shared.quoteStore;
  const swapRepository = overrides.swapRepository ?? shared.swapRepository;
  const analytics = new SwapAnalyticsService();
  const tokenResolver = new TokenResolver();
  const txStatus = new TransactionStatusService();
  const feeTier = new FeeTierService(shared.holdings);

  const quoteService = new QuoteService({ provider, quoteStore, tokenResolver, analytics, feeTier });
  const approvalService = new ApprovalService({ provider, quoteStore });
  const chainedPlan = new ChainedPlanService({ provider, swapRepository, analytics, txStatus });
  const reconciliation = new ReconciliationService({
    provider,
    swapRepository,
    analytics,
    txStatus,
  });
  const executionService = new ExecutionService({
    provider,
    quoteStore,
    swapRepository,
    chainedPlan,
    analytics,
  });

  const swapService = new SwapService({
    quoteService,
    approvalService,
    executionService,
    chainedPlan,
    reconciliation,
    txStatus,
    quoteStore,
    swapRepository,
    feeTier,
  });

  return { provider, quoteStore, swapRepository, analytics, swapService, reconciliation, feeTier };
}

export function getSwapServices(): SwapServices {
  return buildSwapServices();
}

export function resetSwapServices(): void {
  (globalThis as SwapGlobal)[SWAP_STORES_KEY] = null;
}
