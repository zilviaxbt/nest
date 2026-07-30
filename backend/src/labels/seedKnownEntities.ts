import type { AddressEntity, EntityLabel, EntityType } from "../types";
import type { IExplorerRepositories } from "../database/repositories/explorer";
import { KNOWN_ENTITIES, type KnownEntitySeed } from "./knownEntities";

export type { KnownEntitySeed };

export interface InfraAddressConfig {
  factories: string[];
  v3Factories: string[];
  launchFactories: string[];
}

/** Load vendored public known entities for a chain. */
export function loadKnownEntitySeed(chainId: number): KnownEntitySeed[] {
  return KNOWN_ENTITIES.filter((e) => e.chainId === chainId);
}

/** Merge config factory addresses with the vendored seed into a lookup map. */
export function buildInfraLookup(
  chainId: number,
  infra: InfraAddressConfig,
): Map<string, { type: EntityType; name: string; source: string }> {
  const map = new Map<string, { type: EntityType; name: string; source: string }>();

  const put = (addr: string, type: EntityType, name: string, source: string) => {
    const key = addr.toLowerCase();
    if (!map.has(key)) map.set(key, { type, name, source });
  };

  for (const a of infra.factories) put(a, "FACTORY", "DEX Factory", "config:DEX_FACTORY_ADDRESSES");
  for (const a of infra.v3Factories) {
    put(a, "FACTORY", "Uniswap V3 Factory", "config:DEX_V3_FACTORY_ADDRESSES");
  }
  for (const a of infra.launchFactories) {
    put(a, "FACTORY", "Launch Factory", "config:LAUNCH_FACTORY_ADDRESS");
  }

  for (const e of loadKnownEntitySeed(chainId)) {
    put(e.address, e.type, e.name, e.source);
  }

  return map;
}

/**
 * Upsert public known entities + config factories into address_entities / entity_labels.
 * Idempotent — safe to call on API boot.
 */
export async function seedKnownEntities(
  explorer: IExplorerRepositories,
  chainId: number,
  infra: InfraAddressConfig,
): Promise<number> {
  const lookup = buildInfraLookup(chainId, infra);
  const now = Math.floor(Date.now() / 1000);
  let count = 0;

  for (const [address, meta] of lookup) {
    const entity: AddressEntity = {
      address,
      chainId,
      entityType: meta.type,
      entitySubtype: meta.type === "FACTORY" ? "dex" : null,
      displayName: meta.name,
      confidence: 0.95,
      source: "public-seed",
      createdAt: now,
      updatedAt: now,
    };
    await explorer.addresses.upsertEntity(entity);

    const label: EntityLabel = {
      chainId,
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
    };
    await explorer.labels.upsert(label);
    count += 1;
  }

  return count;
}
