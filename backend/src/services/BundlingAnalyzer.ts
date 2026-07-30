import type { AddressRelationship, BundleCluster, BundleReason } from "../types";
import type { IExplorerRepositories } from "../database/repositories/explorer";

export type { BundleCluster, BundleReason };

export interface BundlingResult {
  clusters: BundleCluster[];
  /** address → peer addresses in the same cluster(s) */
  bundledWith: Map<string, string[]>;
}

const EARLY_BUY_WINDOW_SEC = 30 * 60; // 30 minutes after launch/first transfer
const FUNDING_LOOKBACK_SEC = 60 * 60; // funder activity within 1h before first buy
const MIN_CLUSTER_SIZE = 2;
const MAX_CLUSTERS = 24;

/**
 * Detect launch bundling among top holders:
 * - early_buy: first token acquisition in the same early window after launch
 * - shared_funding: common inbound funder shortly before first buy
 * - both: intersection of the above signals
 */
export class BundlingAnalyzer {
  constructor(private readonly explorer: IExplorerRepositories) {}

  public async analyze(
    tokenAddress: string,
    holderAddresses: string[],
    launchTs: number | null,
  ): Promise<BundlingResult> {
    const holders = new Set(holderAddresses.map((a) => a.toLowerCase()));
    if (holders.size < MIN_CLUSTER_SIZE) {
      return { clusters: [], bundledWith: new Map() };
    }

    const firstBuys = await this.explorer.tokenTransfers.firstInboundByToken(
      tokenAddress,
      Math.max(holders.size * 4, 200),
    );
    const firstBuyByAddr = new Map<string, { ts: number; blockNumber: number }>();
    for (const row of firstBuys) {
      const addr = row.address.toLowerCase();
      if (!holders.has(addr)) continue;
      if (!firstBuyByAddr.has(addr)) {
        firstBuyByAddr.set(addr, { ts: row.ts, blockNumber: row.blockNumber });
      }
    }

    const buyTimes = [...firstBuyByAddr.values()].map((v) => v.ts).sort((a, b) => a - b);
    const originTs =
      launchTs && launchTs > 0 ? launchTs : buyTimes.length ? buyTimes[0] : null;

    const earlyBuyClusters = this.clusterEarlyBuys(firstBuyByAddr, originTs);
    const fundingClusters = await this.clusterSharedFunding(firstBuyByAddr, holders);

    const merged = this.mergeClusters(earlyBuyClusters, fundingClusters);
    const clusters = merged.slice(0, MAX_CLUSTERS);
    const bundledWith = this.buildBundledWith(clusters);

    return { clusters, bundledWith };
  }

  private clusterEarlyBuys(
    firstBuyByAddr: Map<string, { ts: number; blockNumber: number }>,
    originTs: number | null,
  ): BundleCluster[] {
    if (originTs == null) return [];

    const early: Array<{ address: string; ts: number }> = [];
    for (const [address, info] of firstBuyByAddr) {
      if (info.ts >= originTs && info.ts <= originTs + EARLY_BUY_WINDOW_SEC) {
        early.push({ address, ts: info.ts });
      }
    }
    if (early.length < MIN_CLUSTER_SIZE) return [];

    const bucketSec = 5 * 60;
    const buckets = new Map<number, string[]>();
    for (const e of early) {
      const key = Math.floor((e.ts - originTs) / bucketSec);
      const list = buckets.get(key) ?? [];
      list.push(e.address);
      buckets.set(key, list);
    }

    const out: BundleCluster[] = [];
    for (const [bucket, members] of buckets) {
      if (members.length < MIN_CLUSTER_SIZE) continue;
      const uniq = [...new Set(members)];
      if (uniq.length < MIN_CLUSTER_SIZE) continue;
      const times = uniq
        .map((a) => firstBuyByAddr.get(a)?.ts)
        .filter((t): t is number => t != null);
      out.push({
        id: `early-${bucket}-${uniq[0].slice(2, 8)}`,
        reason: "early_buy",
        members: uniq,
        windowStart: Math.min(...times),
        windowEnd: Math.max(...times),
        label: `Early buy wave ${bucket + 1}`,
      });
    }
    return out;
  }

  private async clusterSharedFunding(
    firstBuyByAddr: Map<string, { ts: number; blockNumber: number }>,
    holders: Set<string>,
  ): Promise<BundleCluster[]> {
    const funderToHolders = new Map<string, Set<string>>();

    await Promise.all(
      [...firstBuyByAddr.entries()].map(async ([holder, buy]) => {
        const inbound = await this.explorer.relationships.inbound(holder, 24);
        for (const rel of inbound) {
          const funder = rel.src.toLowerCase();
          if (funder === holder) continue;
          if (!this.looksLikeFunding(rel)) continue;
          if (rel.lastTs && rel.lastTs > buy.ts + 120) continue;
          if (rel.firstTs && buy.ts - rel.firstTs > FUNDING_LOOKBACK_SEC * 24) {
            if (!rel.lastTs || buy.ts - rel.lastTs > FUNDING_LOOKBACK_SEC) continue;
          }
          const set = funderToHolders.get(funder) ?? new Set();
          set.add(holder);
          funderToHolders.set(funder, set);
        }
      }),
    );

    const out: BundleCluster[] = [];
    for (const [funder, set] of funderToHolders) {
      const members = [...set].filter((a) => holders.has(a));
      if (members.length < MIN_CLUSTER_SIZE) continue;
      const times = members
        .map((a) => firstBuyByAddr.get(a)?.ts)
        .filter((t): t is number => t != null);
      out.push({
        id: `fund-${funder.slice(2, 10)}`,
        reason: "shared_funding",
        members,
        sharedFunder: funder,
        windowStart: times.length ? Math.min(...times) : undefined,
        windowEnd: times.length ? Math.max(...times) : undefined,
        label: `Shared funder ${funder.slice(0, 6)}…${funder.slice(-4)}`,
      });
    }

    out.sort((a, b) => b.members.length - a.members.length);
    return out;
  }

  private looksLikeFunding(rel: AddressRelationship): boolean {
    const native = (() => {
      try {
        return BigInt(rel.nativeValue || "0") > 0n;
      } catch {
        return Number(rel.nativeValue) > 0;
      }
    })();
    return native || (rel.txCount >= 1 && rel.tokenTransferCount === 0) || rel.txCount >= 2;
  }

  private mergeClusters(early: BundleCluster[], funding: BundleCluster[]): BundleCluster[] {
    const byKey = new Map<string, BundleCluster>();

    const memberKey = (members: string[]) =>
      [...members].map((m) => m.toLowerCase()).sort().join("|");

    for (const c of early) byKey.set(`e:${memberKey(c.members)}`, { ...c });
    for (const c of funding) {
      const key = memberKey(c.members);
      const earlyMatch = byKey.get(`e:${key}`);
      if (earlyMatch) {
        byKey.delete(`e:${key}`);
        byKey.set(`b:${key}`, {
          ...earlyMatch,
          reason: "both",
          sharedFunder: c.sharedFunder,
          label: `Bundled · ${c.sharedFunder ? "funder + early buy" : "both signals"}`,
        });
      } else {
        let merged = false;
        for (const [ek, ec] of byKey) {
          if (!ek.startsWith("e:")) continue;
          const earlySet = new Set(ec.members.map((m) => m.toLowerCase()));
          const overlap = c.members.filter((m) => earlySet.has(m.toLowerCase()));
          if (overlap.length >= MIN_CLUSTER_SIZE && overlap.length >= c.members.length * 0.6) {
            byKey.set(`b:${memberKey(overlap)}`, {
              id: `both-${overlap[0].slice(2, 8)}`,
              reason: "both",
              members: overlap,
              sharedFunder: c.sharedFunder,
              windowStart: ec.windowStart,
              windowEnd: ec.windowEnd,
              label: "Bundled · funding + early buy",
            });
            merged = true;
            break;
          }
        }
        if (!merged) byKey.set(`f:${key}`, { ...c });
      }
    }

    return [...byKey.values()].sort((a, b) => b.members.length - a.members.length);
  }

  private buildBundledWith(clusters: BundleCluster[]): Map<string, string[]> {
    const map = new Map<string, Set<string>>();
    for (const c of clusters) {
      for (const m of c.members) {
        const key = m.toLowerCase();
        const set = map.get(key) ?? new Set();
        for (const peer of c.members) {
          if (peer.toLowerCase() !== key) set.add(peer.toLowerCase());
        }
        map.set(key, set);
      }
    }
    const out = new Map<string, string[]>();
    for (const [k, set] of map) out.set(k, [...set]);
    return out;
  }
}
