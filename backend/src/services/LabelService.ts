import type { ILaunchRepository, IPairRepository, ITokenRepository } from "../interfaces";
import type { EntityLabel, EntityType, RiskLevel } from "../types";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import { DEAD_ADDRESS, ZERO_ADDRESS } from "../indexers/core/decode";
import { buildInfraLookup, type InfraAddressConfig } from "../labels/seedKnownEntities";

/**
 * Canonical entity classification + label resolution, shared by Explorer and Maps.
 * Classification uses only real signals already in the database — never fabricated.
 *
 * Async because the explorer repositories are async (they may be Postgres-backed);
 * the DEX repos (tokens/pairs/launches) stay synchronous (always SQLite).
 */
export class LabelService {
  private deployerCache: { at: number; set: Set<string> } | null = null;
  private readonly infraLookup: Map<string, { type: EntityType; name: string; source: string }>;
  private seeded = false;

  constructor(
    private readonly explorer: IExplorerRepositories,
    private readonly tokens: ITokenRepository,
    private readonly pairs: IPairRepository,
    private readonly launches: ILaunchRepository,
    private readonly chainId: number,
    infra: InfraAddressConfig = { factories: [], v3Factories: [], launchFactories: [] },
  ) {
    this.infraLookup = buildInfraLookup(chainId, infra);
  }

  /** Persist public seed + config factories once (idempotent). */
  public async ensureSeeded(): Promise<void> {
    if (this.seeded) return;
    const now = Math.floor(Date.now() / 1000);
    for (const [address, meta] of this.infraLookup) {
      await this.explorer.addresses.upsertEntity({
        address,
        chainId: this.chainId,
        entityType: meta.type,
        entitySubtype: meta.type === "FACTORY" ? "dex" : null,
        displayName: meta.name,
        confidence: 0.95,
        source: "public-seed",
        createdAt: now,
        updatedAt: now,
      });
      await this.explorer.labels.upsert({
        chainId: this.chainId,
        address,
        name: meta.name,
        category:
          meta.type === "EXCHANGE"
            ? "exchange"
            : meta.type === "BRIDGE"
              ? "bridge"
              : meta.type === "FACTORY" || meta.type === "ROUTER"
                ? "router"
                : meta.type === "TOKEN"
                  ? "token"
                  : "protocol",
        source: meta.source,
        confidence: 0.95,
        isPublic: 1,
        origin: "automatic",
        evidence: meta.source,
        createdAt: now,
        updatedAt: now,
      });
    }
    this.seeded = true;
  }

  /** Canonical entity type for an address, using stored records. */
  public async classify(
    address: string,
  ): Promise<{ type: EntityType; subtype: string | null; displayName: string | null }> {
    await this.ensureSeeded();
    const a = address.toLowerCase();

    const override = await this.explorer.addresses.getEntity(a);
    if (override && override.entityType !== "UNKNOWN") {
      return { type: override.entityType, subtype: override.entitySubtype, displayName: override.displayName };
    }

    const infra = this.infraLookup.get(a);
    if (infra) {
      return { type: infra.type, subtype: "dex", displayName: infra.name };
    }

    if (a === ZERO_ADDRESS || a === DEAD_ADDRESS) return { type: "BURN", subtype: null, displayName: "Burn Address" };

    const pair = await this.pairs.get(a);
    if (pair) return { type: "LIQUIDITY_POOL", subtype: pair.version, displayName: null };

    const token = await this.tokens.get(a);
    if (token) return { type: "TOKEN", subtype: null, displayName: token.symbol };

    if ((await this.deployers()).has(a)) return { type: "DEPLOYER", subtype: null, displayName: null };

    const creation = await this.explorer.contractCreations.get(a);
    const stat = await this.explorer.addresses.get(a);
    if (creation || (stat && stat.isContract)) {
      if (creation?.isProxy) return { type: "PROXY", subtype: null, displayName: null };
      return { type: "CONTRACT", subtype: null, displayName: null };
    }

    return { type: "WALLET", subtype: null, displayName: null };
  }

  /** All resolvable labels for an address (stored + derived). */
  public async labelsFor(address: string): Promise<EntityLabel[]> {
    await this.ensureSeeded();
    const a = address.toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    const out: EntityLabel[] = [...(await this.explorer.labels.forAddress(a))];

    const seen = new Set(out.map((l) => l.name.toLowerCase()));
    const add = (name: string, category: string, confidence: number, evidence: string | null) => {
      if (seen.has(name.toLowerCase())) return;
      seen.add(name.toLowerCase());
      out.push({
        chainId: this.chainId,
        address: a,
        name,
        category,
        source: "nest-derived",
        confidence,
        isPublic: 1,
        origin: "automatic",
        evidence,
        createdAt: now,
        updatedAt: now,
      });
    };

    const infra = this.infraLookup.get(a);
    if (infra) add(infra.name, infra.type === "EXCHANGE" ? "exchange" : "router", 0.95, infra.source);

    if (a === ZERO_ADDRESS || a === DEAD_ADDRESS) add("Burn Address", "burn", 1, "Well-known null/dead address");
    if (await this.pairs.get(a)) add("Liquidity Pool", "liquidity_pool", 0.9, "Present in indexed pairs");
    if (await this.tokens.get(a)) add("Token Contract", "token", 0.9, "Present in indexed tokens");
    if ((await this.deployers()).has(a)) add("Token Deployer", "deployer", 0.8, "Deployed a launch");
    if (await this.explorer.contractCreations.get(a)) add("Contract", "contract", 0.7, "Has a creation record");

    return out;
  }

  public async riskLevel(address: string): Promise<RiskLevel> {
    const labels = await this.explorer.labels.forAddress(address.toLowerCase());
    if (labels.some((l) => l.category === "suspicious" || l.category === "blacklist")) return "HIGH";
    return "UNKNOWN";
  }

  private async deployers(): Promise<Set<string>> {
    const now = Date.now();
    if (this.deployerCache && now - this.deployerCache.at < 60_000) return this.deployerCache.set;
    const set = new Set<string>();
    for (const l of await this.launches.list(500)) {
      if (l.deployer) set.add(l.deployer.toLowerCase());
    }
    this.deployerCache = { at: now, set };
    return set;
  }
}
