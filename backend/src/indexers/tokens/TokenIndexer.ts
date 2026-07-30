import { BaseEventHandler } from "../../indexer/handlers";

/**
 * TokenIndexer — discovers tokens and their metadata.
 *
 * Listens for ERC-20 `Transfer`/`Approval` to detect active tokens. Future work:
 * resolve name/symbol/decimals via the TokenMetadataService and cache them.
 * Stage 1: placeholder only.
 */
export class TokenIndexer extends BaseEventHandler {
  public readonly name = "TokenIndexer";
  public readonly events = ["Transfer", "Approval"] as const;
}
