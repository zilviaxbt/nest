import { env } from "@/lib/env";
import { getProvider } from "../providers/provider-factory";
import type { BlockchainProvider } from "../interfaces/blockchain-provider";
import type { IndexerPort } from "../interfaces/indexer-port";
import type { ExplorerPort } from "../interfaces/explorer-port";
import type { PricePort } from "../interfaces/price-port";
import type { DexPort } from "../interfaces/dex-port";
import { PlaceholderIndexer } from "../adapters/placeholder-indexer";
import { HttpIndexer } from "../adapters/http-indexer";
import { DexScreenerIndexer } from "../adapters/dexscreener-indexer";
import { NestIndexer } from "../adapters/nest-indexer";
import { ConfigExplorer } from "../adapters/config-explorer";
import { PlaceholderPrice, HttpPrice } from "../adapters/placeholder-price";
import { ConfigDex } from "../adapters/config-dex";
import { BlocksService } from "./blocks-service";
import { TransactionsService } from "./transactions-service";
import { WalletService } from "./wallet-service";
import { TokensService } from "./tokens-service";
import { NftService } from "./nft-service";
import { ExplorerService } from "./explorer-service";
import { PriceService } from "./price-service";
import { PoolsService } from "./pools-service";
import { TradesService } from "./trades-service";
import { CandlesService } from "./candles-service";
import { SearchService } from "./search-service";
import { LaunchesService } from "./launches-service";
import { BridgeService, DefiService } from "./bridge-defi-service";
import { PremiumService } from "./premium-service";
import { OrbitBridgeIndexer } from "../adapters/orbit-bridge-indexer";

export interface AppServices {
  provider: BlockchainProvider;
  indexer: IndexerPort;
  explorer: ExplorerPort;
  price: PricePort;
  dex: DexPort;
  blocks: BlocksService;
  transactions: TransactionsService;
  wallet: WalletService;
  tokens: TokensService;
  nft: NftService;
  explorerService: ExplorerService;
  priceService: PriceService;
  pools: PoolsService;
  trades: TradesService;
  candles: CandlesService;
  search: SearchService;
  launches: LaunchesService;
  bridge: BridgeService;
  defi: DefiService;
  premium: PremiumService;
}

let cached: AppServices | null = null;

function createIndexer(provider: BlockchainProvider): IndexerPort {
  const url = provider.getConfig().indexerUrl ?? env.INDEXER_URL;
  const mode = env.INDEXER_PROVIDER ?? "nest";
  const chainId =
    env.DEXSCREENER_CHAIN_ID || provider.getConfig().key || env.ACTIVE_CHAIN;

  if (mode === "nest") {
    // Our own backend serves core screener data; DexScreener remains the
    // fallback for features the backend does not index yet (launches, etc.).
    return new NestIndexer(env.NEST_API_URL, new DexScreenerIndexer(chainId));
  }

  if (mode === "http") {
    if (!url) {
      console.warn("[services] INDEXER_PROVIDER=http but INDEXER_URL is empty — using placeholder");
      return new PlaceholderIndexer();
    }
    return new HttpIndexer(url);
  }

  if (mode === "placeholder") return new PlaceholderIndexer();

  // dexscreener
  return new DexScreenerIndexer(chainId);
}

function createPricePort(provider: BlockchainProvider): PricePort {
  const url = provider.getConfig().priceApiUrl ?? env.PRICE_API_URL;
  if (url) return new HttpPrice(url);
  return new PlaceholderPrice();
}

/** Composition root — API routes should call getServices(), never construct providers. */
export function getServices(): AppServices {
  if (cached) return cached;

  const provider = getProvider();
  const indexer = createIndexer(provider);
  const explorer = new ConfigExplorer(provider.getConfig());
  const price = createPricePort(provider);
  const dex = new ConfigDex(provider.getConfig());

  const orbitBridge = new OrbitBridgeIndexer({
    ethereumRpcUrl: process.env.ETHEREUM_RPC_URL || "",
    robinhoodRpcUrl:
      process.env.ROBINHOOD_RPC_URL ||
      process.env.RPC_URL ||
      "",
  });

  cached = {
    provider,
    indexer,
    explorer,
    price,
    dex,
    blocks: new BlocksService(provider),
    transactions: new TransactionsService(provider, explorer),
    wallet: new WalletService(provider, indexer),
    tokens: new TokensService(provider, indexer),
    nft: new NftService(provider),
    explorerService: new ExplorerService(explorer),
    priceService: new PriceService(price),
    pools: new PoolsService(indexer),
    trades: new TradesService(indexer),
    candles: new CandlesService(indexer),
    search: new SearchService(indexer),
    launches: new LaunchesService(indexer),
    bridge: new BridgeService(orbitBridge),
    defi: new DefiService(indexer, dex),
    premium: new PremiumService(indexer),
  };

  return cached;
}

export function resetServices(): void {
  cached = null;
}
