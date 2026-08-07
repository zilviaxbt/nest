"use client";

import { useState } from "react";
import { MessageCircle } from "lucide-react";

import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import { useChat } from "@/lib/chat/context";
import { deriveSendMessageState } from "@/lib/chat/message-button-state";
import { useSocial } from "@/lib/social/context";
import { useWallet } from "@/lib/wallet/context";

/**
 * "Send message" action on a claimed profile's AddressHero card — AddFriendButton's
 * sibling. It opens the floating chat widget focused on the DM thread with this
 * wallet and deliberately ignores friend state: whether the message lands as a
 * normal thread or a quarantined message request is decided on the recipient's
 * side by the server (lib/chat/dm-request-store).
 */
export function SendMessageButton({
  profileAddress,
  className,
}: {
  /** The claimed wallet this page is about (PublicProfile.address). */
  profileAddress: string;
  className?: string;
}) {
  const { address, isConnected, isConnecting } = useWallet();
  const { openChatWidget } = useChat();
  const { openDmWith } = useSocial();
  const [walletModalOpen, setWalletModalOpen] = useState(false);

  const state = deriveSendMessageState(isConnected ? address : null, profileAddress);

  if (state === "not-connected") {
    return (
      <div className={className}>
        <button
          type="button"
          onClick={() => setWalletModalOpen(true)}
          disabled={isConnecting}
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground transition-colors duration-150 hover:bg-secondary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <MessageCircle className="h-3.5 w-3.5" />
          {isConnecting ? "Connecting…" : "Connect to message"}
        </button>
        <WalletConnectModal open={walletModalOpen} onClose={() => setWalletModalOpen(false)} />
      </div>
    );
  }

  // The owner sees the button too — disabled with an honest reason — matching
  // AddFriendButton: visible beats vanished.
  if (state === "self") {
    return (
      <div className={className}>
        <button
          type="button"
          disabled
          title="You can't message yourself"
          className="inline-flex h-8 items-center gap-1.5 rounded border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground opacity-40"
        >
          <MessageCircle className="h-3.5 w-3.5" />
          Send message
        </button>
        <p className="mt-1.5 text-[11px] text-muted-foreground">You can&apos;t message yourself.</p>
      </div>
    );
  }

  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => {
          openDmWith(profileAddress);
          openChatWidget();
        }}
        className="inline-flex h-8 items-center gap-1.5 rounded border border-btn/50 bg-transparent px-3 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <MessageCircle className="h-3.5 w-3.5" />
        Send message
      </button>
    </div>
  );
}
