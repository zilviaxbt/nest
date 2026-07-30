import { BaseEventHandler } from "../../indexer/handlers";

/**
 * HolderIndexer — tracks token holder sets and balances.
 *
 * Listens for ERC-20 `Transfer`. Future work: maintain balance deltas per
 * address to power holder counts, holder charts and top-holder tables.
 * Stage 1: placeholder only.
 */
export class HolderIndexer extends BaseEventHandler {
  public readonly name = "HolderIndexer";
  public readonly events = ["Transfer"] as const;
}
