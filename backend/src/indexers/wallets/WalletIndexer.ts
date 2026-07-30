import { BaseEventHandler } from "../../indexer/handlers";

/**
 * WalletIndexer — builds per-wallet activity.
 *
 * Listens for `Transfer` and `Swap` to attribute activity to wallets. Future
 * work: wallet pages, smart-wallet detection and whale alerts.
 * Stage 1: placeholder only.
 */
export class WalletIndexer extends BaseEventHandler {
  public readonly name = "WalletIndexer";
  public readonly events = ["Transfer", "Swap"] as const;
}
