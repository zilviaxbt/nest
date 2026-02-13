import { galascope } from "./galascope";
import { tradeSchema, type Trade } from "@/lib/types";

function parseTrades(raw: unknown): Trade[] {
  if (!Array.isArray(raw)) return [];
  const out: Trade[] = [];
  for (const item of raw) {
    const r = tradeSchema.safeParse(item);
    if (r.success) out.push(r.data);
  }
  return out;
}

/** Fetch recent pool trades via website_pool_trades_dispatcher (preferred when pool_hash available). */
export async function fetchPoolTradesByHash(poolHash: string, limit = 50): Promise<Trade[]> {
  const raw = await galascope.rpc<unknown[]>(
    "website_pool_trades_dispatcher",
    { pool_hash: poolHash, limit },
    `0-${limit - 1}`
  );
  return parseTrades(Array.isArray(raw) ? raw : []);
}

export async function fetchSwaps(params: {
  order?: string;
  limit?: number;
  poolName?: string; // filter by pool not directly; we filter by swap_token_* in vfact
} = {}): Promise<Trade[]> {
  const search: Record<string, string> = {
    swap_token_0_amt: "is.not.null",
    order: params.order ?? "block_number.desc,tx_in_block.desc,op_index.asc",
  };
  const range =
    params.limit != null ? `0-${Math.max(0, params.limit - 1)}` : "0-99";
  const raw = await galascope.getTable<unknown>(
    "vfact_gc_transactions",
    search,
    range
  );
  return parseTrades(raw);
}

export async function fetchSwapsByTx(txNumber: string): Promise<Trade[]> {
  const search: Record<string, string> = {
    tx_number: `eq.${txNumber}`,
    order: "op_index.asc",
  };
  const raw = await galascope.getTable<unknown>(
    "vfact_gc_transactions",
    search,
    "0-49"
  );
  return parseTrades(raw);
}

export async function fetchSwapsByWallet(
  wallet: string,
  page = 0,
  size = 20
): Promise<Trade[]> {
  const data = await galascope.rpc<unknown[]>("website_tx_dispatcher", {
    endpoint: "get_wallet_txs",
    address: wallet,
    page,
    size: Math.min(50, size),
  });
  return parseTrades(data);
}
