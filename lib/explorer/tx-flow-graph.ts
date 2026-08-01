import type { TransferDto } from "@/lib/explorer/types";
import { formatAmount, formatNative } from "@/lib/explorer/format";
import type { NestEdge, NestNode, NodeCategory } from "@/lib/maps/types";

const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_TRANSFERS = 8;

const COL_GAP = 220;
const ROW_GAP = 130;
/** Extra vertical room when Sender + orphan Call target share a column. */
const CALL_STACK_GAP = 210;
/** Slight right nudge so Call target isn't stacked under Sender's label. */
const CALL_TARGET_X_NUDGE = 72;
const NODE_SIZE_PRIMARY = 72;
const NODE_SIZE_OTHER = 56;

export type TxFlowEdgeKind = "transfer" | "call";

export interface TxFlowEdgeSpec {
  id: string;
  /** Lowercased address — matches React Flow node id. */
  source: string;
  /** Lowercased address — matches React Flow node id. */
  target: string;
  kind: TxFlowEdgeKind;
  /** Formatted amount only, e.g. "0.0495" or "2,167,323". */
  amountText: string;
  tokenSymbol: string;
  tokenAddress: string | null;
  direction: NestEdge["direction"];
  laneOffset: number;
}

export type TxFlowNodeRole = "sender" | "callTarget" | "other";

export interface TxFlowNodeSpec {
  /** Lowercased address used as React Flow node id. */
  id: string;
  address: string;
  nest: NestNode;
  size: number;
  category: NodeCategory;
  position: { x: number; y: number };
  role: TxFlowNodeRole;
  rank: number;
  /** True when this address appears in a native/token transfer as from or to. */
  inAssetFlow: boolean;
}

export interface TxFlowGraphModel {
  nodes: TxFlowNodeSpec[];
  edges: TxFlowEdgeSpec[];
  hiddenTransferCount: number;
  methodLabel: string;
}

function norm(a: string): string {
  return a.toLowerCase();
}

function categoryFor(address: string, role: TxFlowNodeRole): NodeCategory {
  if (norm(address) === ZERO) return "unknown";
  if (role === "sender") return "wallet";
  if (role === "callTarget") return "token_contract";
  return "unknown";
}

function nicknameFor(args: {
  address: string;
  role: TxFlowNodeRole;
  isDeploy: boolean;
  inAssetFlow: boolean;
  receivedNative: boolean;
}): string | undefined {
  const { address, role, isDeploy, inAssetFlow, receivedNative } = args;
  if (role === "sender") return "Sender";
  if (role === "callTarget") {
    if (isDeploy) return "New contract";
    // Clarify: tx.to is who was *called*, not necessarily who received tokens.
    if (!inAssetFlow && !receivedNative) return "Call target · no tokens";
    if (receivedNative && !inAssetFlow) return "Call target";
    return "Call target";
  }
  if (norm(address) === ZERO) return "Zero address";
  return undefined;
}

function stackY(count: number, index: number, gap: number): number {
  if (count <= 1) return 0;
  const total = (count - 1) * gap;
  return -total / 2 + index * gap;
}

/**
 * Longest-path layering so token hops read left → right.
 * Roots (no inbound transfers) sit on the left; sinks on the right.
 * Call edges must not be included — they are interaction, not asset flow.
 */
function computeRanks(
  nodeIds: string[],
  edges: Array<{ source: string; target: string }>,
): Map<string, number> {
  const ids = new Set(nodeIds);
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const id of nodeIds) {
    outgoing.set(id, []);
    indegree.set(id, 0);
  }
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue;
    outgoing.get(e.source)!.push(e.target);
    indegree.set(e.target, (indegree.get(e.target) ?? 0) + 1);
  }

  const ranks = new Map<string, number>();
  const queue: string[] = [];
  for (const id of nodeIds) {
    if ((indegree.get(id) ?? 0) === 0) {
      ranks.set(id, 0);
      queue.push(id);
    }
  }
  queue.sort((a, b) => {
    if (a === ZERO) return -1;
    if (b === ZERO) return 1;
    return a.localeCompare(b);
  });

  const pending = new Map(indegree);
  const q = [...queue];
  while (q.length) {
    const id = q.shift()!;
    const base = ranks.get(id) ?? 0;
    for (const next of outgoing.get(id) ?? []) {
      ranks.set(next, Math.max(ranks.get(next) ?? 0, base + 1));
      const left = (pending.get(next) ?? 1) - 1;
      pending.set(next, left);
      if (left === 0) q.push(next);
    }
  }

  let maxRank = 0;
  for (const r of ranks.values()) maxRank = Math.max(maxRank, r);
  for (const id of nodeIds) {
    if (!ranks.has(id)) {
      maxRank += 1;
      ranks.set(id, maxRank);
    }
  }

  return ranks;
}

/**
 * Build a Nest-style flow graph from a transaction's real native + ERC-20
 * movements. Nodes are layered left→right by transfer topology. The tx `to`
 * address is labeled as Call target (not “Recipient”) and linked with a
 * dashed call edge when it isn't part of the asset path.
 */
export function buildTxFlowGraph(args: {
  from: string;
  to: string | null;
  createdContract: string | null;
  method?: string | null;
  nativeValue?: string;
  tokenTransfers: TransferDto[];
  nativeSymbol?: string;
}): TxFlowGraphModel {
  const {
    from,
    to,
    createdContract,
    method,
    nativeValue,
    tokenTransfers,
    nativeSymbol = "ETH",
  } = args;

  const isDeploy = Boolean(createdContract);
  const callTargetAddr = createdContract ?? to;
  const senderKey = norm(from);
  const callTargetKey = callTargetAddr ? norm(callTargetAddr) : null;

  const visible = tokenTransfers.slice(0, MAX_TRANSFERS);
  const hiddenTransferCount = Math.max(0, tokenTransfers.length - MAX_TRANSFERS);
  const hasNative = nativeValue != null && nativeValue !== "0" && Boolean(to || callTargetAddr);
  const receivedNative =
    hasNative && callTargetKey != null && norm(to ?? callTargetAddr!) === callTargetKey;

  const addressSet = new Map<string, string>();
  const add = (a: string | null | undefined) => {
    if (!a) return;
    const k = norm(a);
    if (!addressSet.has(k)) addressSet.set(k, a);
  };
  add(from);
  add(callTargetAddr);
  for (const t of visible) {
    add(t.from);
    add(t.to);
  }
  if (hasNative) {
    add(from);
    add(to ?? callTargetAddr);
  }

  const pairCounts = new Map<string, number>();
  const pairKey = (s: string, t: string) => (s < t ? `${s}|${t}` : `${t}|${s}`);
  const edges: TxFlowEdgeSpec[] = [];

  const pushEdge = (
    spec: Omit<TxFlowEdgeSpec, "laneOffset" | "source" | "target"> & {
      source: string;
      target: string;
    },
  ) => {
    const source = norm(spec.source);
    const target = norm(spec.target);
    const key = `${spec.kind}:${pairKey(source, target)}`;
    const idx = pairCounts.get(key) ?? 0;
    pairCounts.set(key, idx + 1);
    const laneOffset = (idx % 2 === 0 ? 1 : -1) * Math.ceil((idx + 1) / 2) * 16;
    edges.push({
      ...spec,
      source,
      target,
      laneOffset: idx === 0 ? 0 : laneOffset,
    });
  };

  if (hasNative && (to || callTargetAddr)) {
    const nativeTo = to ?? callTargetAddr!;
    const full = formatNative(nativeValue!, nativeSymbol, 5);
    const amountText = full.endsWith(` ${nativeSymbol}`)
      ? full.slice(0, -(nativeSymbol.length + 1))
      : full;
    pushEdge({
      id: `native-${norm(from)}-${norm(nativeTo)}`,
      source: from,
      target: nativeTo,
      kind: "transfer",
      amountText,
      tokenSymbol: nativeSymbol,
      tokenAddress: null,
      direction: "out",
    });
  }

  for (const t of visible) {
    const symbol = t.symbol ?? "token";
    pushEdge({
      id: `tt-${t.txHash}-${t.logIndex}`,
      source: t.from,
      target: t.to,
      kind: "transfer",
      amountText: formatAmount(t.amount, t.decimals),
      tokenSymbol: symbol,
      tokenAddress: t.token,
      direction: t.isMint ? "in" : t.isBurn ? "out" : "swap",
    });
  }

  const transferEdges = edges.filter((e) => e.kind === "transfer");
  const inAssetFlow = new Set<string>();
  for (const e of transferEdges) {
    inAssetFlow.add(e.source);
    inAssetFlow.add(e.target);
  }

  // Interaction edge: Sender called this contract (even if no tokens touched it).
  if (callTargetKey && callTargetKey !== senderKey) {
    pushEdge({
      id: `call-${senderKey}-${callTargetKey}`,
      source: from,
      target: callTargetAddr!,
      kind: "call",
      amountText: "",
      tokenSymbol: "call",
      tokenAddress: null,
      direction: "out",
    });
  }

  const nodeIds = [...addressSet.keys()];
  const ranks = computeRanks(
    nodeIds,
    transferEdges.map((e) => ({ source: e.source, target: e.target })),
  );

  // Orphan call target (not in asset flow): sit beside the Sender so the dashed
  // call edge is local and doesn't look like a missing token hop.
  if (callTargetKey && !inAssetFlow.has(callTargetKey)) {
    ranks.set(callTargetKey, ranks.get(senderKey) ?? 0);
  }

  const byRank = new Map<number, string[]>();
  for (const id of nodeIds) {
    const r = ranks.get(id) ?? 0;
    const list = byRank.get(r) ?? [];
    list.push(id);
    byRank.set(r, list);
  }
  for (const [, list] of byRank) {
    list.sort((a, b) => {
      const score = (id: string) =>
        id === senderKey ? 0 : id === callTargetKey ? 1 : id === ZERO ? 2 : 3;
      const d = score(a) - score(b);
      return d !== 0 ? d : a.localeCompare(b);
    });
  }

  const nodes: TxFlowNodeSpec[] = [];
  const sortedRanks = [...byRank.keys()].sort((a, b) => a - b);

  for (const rank of sortedRanks) {
    const col = byRank.get(rank)!;
    const orphanCallInCol =
      callTargetKey != null &&
      col.includes(callTargetKey) &&
      !inAssetFlow.has(callTargetKey) &&
      col.includes(senderKey);
    const gap = orphanCallInCol ? CALL_STACK_GAP : ROW_GAP;

    col.forEach((id, i) => {
      const address = addressSet.get(id)!;
      const role: TxFlowNodeRole =
        id === senderKey ? "sender" : id === callTargetKey ? "callTarget" : "other";
      const asset = inAssetFlow.has(id);
      const category = categoryFor(address, role);
      const size = role === "other" ? NODE_SIZE_OTHER : NODE_SIZE_PRIMARY;
      const x =
        rank * COL_GAP + (role === "callTarget" && !asset ? CALL_TARGET_X_NUDGE : 0);
      const y = stackY(col.length, i, gap);
      const nest: NestNode = {
        address,
        category,
        nickname: nicknameFor({
          address,
          role,
          isDeploy,
          inAssetFlow: asset,
          receivedNative: role === "callTarget" && receivedNative,
        }),
        isCenter: role === "sender",
        txCount: role === "other" ? 1 : 3,
      };
      nodes.push({
        id,
        address,
        nest,
        size,
        category,
        position: { x: x - size / 2, y: y - size / 2 },
        role,
        rank,
        inAssetFlow: asset,
      });
    });
  }

  return {
    nodes,
    edges,
    hiddenTransferCount,
    methodLabel: isDeploy ? "deploy" : method ?? "call",
  };
}
