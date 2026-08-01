"use client";

import { memo } from "react";
import { NodeToolbar, Position, type NodeProps } from "@xyflow/react";
import { WalletNode, type MapNodeData } from "@/components/maps/nodes";
import { AddressActionMenu, type AddressActionKind } from "@/components/explorer/ui/AddressActionMenu";

function kindForCategory(category: MapNodeData["node"]["category"]): AddressActionKind {
  if (category === "token_contract") return "contract";
  return "address";
}

/**
 * Nest bubble node for tx visual flow, with a View info / View Maps toolbar
 * when the node is selected.
 */
function TxFlowNodeComponent(props: NodeProps) {
  const d = props.data as unknown as MapNodeData;
  const address = d.node.address;
  const kind = kindForCategory(d.node.category);

  return (
    <>
      <WalletNode {...props} />
      <NodeToolbar
        isVisible={Boolean(d.isSelected)}
        position={Position.Bottom}
        offset={28}
        className="!z-50"
      >
        <AddressActionMenu address={address} kind={kind} open panelOnly />
      </NodeToolbar>
    </>
  );
}

export const TxFlowNode = memo(TxFlowNodeComponent);

export const txFlowNodeTypes = {
  txFlowNode: TxFlowNode,
};
