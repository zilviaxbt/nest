"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useWallet } from "@/lib/wallet/context";

const INSTALL_LINKS = [
  { name: "MetaMask", href: "https://metamask.io" },
  { name: "Coinbase Wallet", href: "https://www.coinbase.com/wallet" },
];

/**
 * Lets the user pick which detected EIP-6963 wallet to connect with, rather
 * than silently defaulting to whichever provider announced first.
 */
export function WalletConnectModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { discoveredWallets, connect, isConnecting, isConnected } = useWallet();
  const [pendingUuid, setPendingUuid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setPendingUuid(null);
      setError(null);
    }
  }, [open]);

  // Close automatically once a connection is established.
  useEffect(() => {
    if (open && isConnected) onClose();
  }, [open, isConnected, onClose]);

  const handleConnect = async (uuid: string) => {
    setError(null);
    setPendingUuid(uuid);
    try {
      await connect(uuid);
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to connect wallet.";
      // Don't surface a scary error when the user simply dismissed the prompt.
      setError(/user rejected|denied/i.test(message) ? "Connection request rejected." : message);
    } finally {
      setPendingUuid(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <DialogContent className="gap-3">
        <DialogTitle>Connect a wallet</DialogTitle>

        {discoveredWallets.length > 0 ? (
          <>
            <p className="text-[12px] text-muted-foreground">
              {discoveredWallets.length} wallet{discoveredWallets.length !== 1 ? "s" : ""} detected
            </p>
            <div className="space-y-2">
              {discoveredWallets.map((w) => {
                const busy = isConnecting && pendingUuid === w.uuid;
                return (
                  <button
                    key={w.uuid}
                    type="button"
                    disabled={isConnecting}
                    onClick={() => handleConnect(w.uuid)}
                    className="flex w-full items-center gap-3 rounded-2xl bg-muted/50 px-3.5 py-3 text-left transition-colors hover:bg-muted focus:outline-none focus:ring-2 focus:ring-ring/50 disabled:opacity-60"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={w.icon} alt={w.name} width={32} height={32} className="rounded-lg" />
                    <span className="flex-1 text-sm font-semibold text-foreground">{w.name}</span>
                    {busy ? (
                      <Loader2 className="h-4 w-4 motion-safe:animate-spin text-muted-foreground" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <div className="rounded-2xl border border-dashed border-border bg-muted/30 p-5 text-center">
            <p className="text-sm font-semibold text-foreground">No wallets detected</p>
            <p className="mt-1 text-[12px] text-muted-foreground">
              Install a browser wallet extension, then reopen this dialog.
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {INSTALL_LINKS.map((w) => (
                <a
                  key={w.name}
                  href={w.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                >
                  {w.name}
                </a>
              ))}
            </div>
          </div>
        )}

        {error ? (
          <p className="rounded-lg bg-destructive/10 px-3 py-2 text-[12px] text-destructive">{error}</p>
        ) : null}

        <p className="text-[11px] text-muted-foreground/70">
          Any EIP-6963 EVM wallet works. You&apos;ll be asked to switch to Robinhood Chain on connect.
        </p>
      </DialogContent>
    </Dialog>
  );
}
