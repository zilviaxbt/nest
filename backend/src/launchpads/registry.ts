/**
 * Launchpad registry — the single in-code source of truth for which launchpads
 * exist on Robinhood Chain, how their launches materialize on-chain, and how to
 * attribute a `launches` row (or a freshly discovered pool) to a pad.
 *
 * Two attribution axes, matching the two ways launches reach the DB:
 *  - `launchEventFactories`: contracts that emit `TokenLaunched` (the NOXA path,
 *    ingested by LaunchIndexer). A launches row written from that path stores the
 *    EVENT factory in `factory`.
 *  - `poolFactories`: AMM factories whose new token/WETH pools ARE the launch
 *    (instant-pool pads — no bonding curve, the pool exists from block one). A
 *    launches row synthesized from pair discovery stores the POOL factory in
 *    `factory` (see LaunchSynthesizer).
 *
 * Deliberately NOT in this registry: the generic DEX factories that anyone can
 * use directly (0x8bceaa40…, 0xfc2e4da3… v2, 0x1f7d7550… Uniswap V3) — a pool
 * from those is just a pool, not a launchpad launch.
 */

/** How a pad's launches materialize on-chain. */
export type LaunchpadKind =
  /** The launch tx creates a normal AMM pool directly — no curve phase. */
  | "instant-pool"
  /** Token trades on an internal curve first, pool appears at graduation. */
  | "bonding-curve"
  /** Pools live inside a Uniswap V4 PoolManager singleton (hook-addressed). */
  | "v4-hooks"
  /** Launches are announced by a dedicated `TokenLaunched`-style event. */
  | "event-factory";

export type LaunchpadStatus = "active" | "dead";

export interface LaunchpadEntry {
  /** Stable identifier used as the API's per-row `source` value. */
  readonly slug: string;
  /** Human-readable pad name for the UI. */
  readonly name: string;
  /** Public site base URL (token pages are `url + "/" + token`), null if unknown. */
  readonly url: string | null;
  readonly kind: LaunchpadKind;
  readonly status: LaunchpadStatus;
  /** AMM factories whose pools are this pad's launches (lowercased). */
  readonly poolFactories: readonly string[];
  /** User-facing entry contracts (proxies/routers users call to launch, lowercased). */
  readonly entryContracts: readonly string[];
  /** Contracts emitting the pad's launch event (`TokenLaunched`), lowercased. */
  readonly launchEventFactories: readonly string[];
  /** Pad-specific graduation target in native units (falls back to config). */
  readonly graduationTargetNative?: number;
}

export const LAUNCHPADS: readonly LaunchpadEntry[] = [
  {
    slug: "pons",
    name: "Pons",
    // TODO: confirm Pons' public site before linking token pages from the UI.
    url: null,
    kind: "instant-pool",
    status: "active",
    // Every Pons launch creates the token via newTokenV6 on the proxy and its
    // token/WETH pool from this dedicated factory in the SAME creation tx.
    poolFactories: ["0x0d1ebb179cdbca88d74c923c4255cb2b17474afd"],
    entryContracts: ["0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09"],
    launchEventFactories: [],
  },
  {
    // TODO: "Party" is a placeholder derived from the verified contract name
    // ("PartyFactory") — confirm the public brand before surfacing prominently.
    slug: "party",
    name: "Party",
    url: null,
    kind: "instant-pool",
    status: "active",
    poolFactories: ["0xe51960f1b45f1c9fb6d166e6a884f866fc70433b"],
    // Verified entry point; launches go through its launch() method.
    entryContracts: ["0x626c3d09b65bf5d1d40e0d5f25e19fa49783b3d4"],
    launchEventFactories: [],
  },
  {
    slug: "openfair",
    name: "Openfair",
    // TODO: confirm Openfair's public site before linking token pages.
    url: null,
    // Instant-V3 mode: pools are born via NonfungiblePositionManager.mint against
    // this dedicated V3 factory (the position manager is shared infrastructure,
    // not an Openfair entry contract, so it is deliberately not listed here).
    kind: "instant-pool",
    status: "active",
    poolFactories: ["0x1ac9db4a2608ba45d6127b1737949b51bb54b7f3"],
    entryContracts: [],
    launchEventFactories: [],
  },
  {
    slug: "noxa",
    name: "NOXA Fun",
    url: "https://fun.noxa.fi/rh",
    kind: "event-factory",
    // Frozen July 12 — no new TokenLaunched events, but historical launches
    // remain attributable and must keep resolving to this entry.
    status: "dead",
    poolFactories: [],
    entryContracts: [],
    launchEventFactories: ["0x52453b4289a6c3a70bb8b4682bcd3d8731267e28"],
    graduationTargetNative: 4.2,
  },
  {
    // Stage 3: pools.trade launches live inside the Uniswap V4 PoolManager
    // singleton at 0x8366a39cc670b4001a1121b8f6a443a643e40951 — pools there are
    // ids inside the manager, not standalone pair contracts, so today's
    // pair-discovery synthesis cannot see them. Listed with empty factories so
    // the API already reports it as a known pad (with zero counts) until the
    // V4 ingestion lands.
    slug: "poolstrade",
    name: "pools.trade",
    url: null,
    kind: "v4-hooks",
    status: "active",
    poolFactories: [],
    entryContracts: [],
    launchEventFactories: [],
  },
];

/** slug -> entry (registry slugs are unique by construction). */
const BY_SLUG = new Map<string, LaunchpadEntry>(LAUNCHPADS.map((p) => [p.slug, p]));

const BY_POOL_FACTORY = new Map<string, LaunchpadEntry>();
const BY_LAUNCH_EVENT_FACTORY = new Map<string, LaunchpadEntry>();
for (const pad of LAUNCHPADS) {
  for (const f of pad.poolFactories) BY_POOL_FACTORY.set(f.toLowerCase(), pad);
  for (const f of pad.launchEventFactories) BY_LAUNCH_EVENT_FACTORY.set(f.toLowerCase(), pad);
}

/** The pad whose dedicated AMM factory created this pool, if any. */
export function byPoolFactory(address: string): LaunchpadEntry | undefined {
  return BY_POOL_FACTORY.get(address.toLowerCase());
}

/** The pad that emits launch events from this contract, if any. */
export function byLaunchEventFactory(address: string): LaunchpadEntry | undefined {
  return BY_LAUNCH_EVENT_FACTORY.get(address.toLowerCase());
}

export function bySlug(slug: string): LaunchpadEntry | undefined {
  return BY_SLUG.get(slug.toLowerCase());
}

/** Every registered pad (for status listings — includes zero-count pads). */
export function allLaunchpads(): readonly LaunchpadEntry[] {
  return LAUNCHPADS;
}
