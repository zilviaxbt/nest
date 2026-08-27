"use client";

/**
 * Pair-page alert creation WITHOUT leaving the chart — the masthead's
 * "Create alert" chip opens this dialog instead of navigating to
 * /notifications, because the level being typed usually comes from the chart
 * that would otherwise be gone. Hosts the SAME CreateAlertForm the Alerts
 * Center runs (chrome="bare"; this dialog owns the chrome), prefilled with the
 * page's pair. Wallet connect + signature stay inside the Create click
 * (WalletConnectModal rendered here, same contract as the Alerts Center).
 *
 * After a create there is no Active book beside the form to prove it landed,
 * so the dialog says so itself with an 11px mono line + a link to the full
 * Alerts Center for managing the book.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { WalletConnectModal } from "@/components/wallet/WalletConnectModal";
import {
  CreateAlertForm,
  toPickerPairs,
} from "@/components/alerts/CreateAlertForm";
import type { AlertKind } from "@/lib/alerts/display";
import { usePoolsData } from "@/lib/hooks/usePoolsData";
import { useWallet } from "@/lib/wallet/context";

export function CreateAlertDialog({
  open,
  onClose,
  poolName,
  initialKind,
  initialWallet,
  initialNftContract,
  initialNftName,
}: {
  open: boolean;
  onClose: () => void;
  /** The pair page's pool_name — prefills the picker (poolName or primary_pool
   * match). Null for hosts with no pair context (the /launchpads entry point). */
  poolName: string | null;
  /** Kind the form opens on (default preserves the original price-cross). */
  initialKind?: AlertKind;
  /** Pre-fills the wallet field (Follow buttons: launch-deployer/wallet-trade). */
  initialWallet?: string;
  /** NFT entry points (the collection page) prefill the watched contract… */
  initialNftContract?: string;
  /** …and its display name, which becomes the rule label. */
  initialNftName?: string;
}) {
  const { address, signMessage } = useWallet();
  // Same shared cache the Alerts Center picker rides — what you can pick is
  // exactly what the backend evaluator can fire on.
  const { pools, loading: poolsLoading, error: poolsError } = usePoolsData(100);
  const pairs = useMemo(() => toPickerPairs(pools), [pools]);

  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [connectCancelledAt, setConnectCancelledAt] = useState(0);
  const [createdCount, setCreatedCount] = useState(0);

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        <DialogContent className="sm:w-[400px]">
          <DialogTitle className="terminal-title text-[12px] font-semibold">
            Create alert
          </DialogTitle>
          <div className="-mt-1 max-h-[65vh] overflow-y-auto pr-1">
            <CreateAlertForm
              // Remount when the prefilled wallet changes — the wallet field
              // seeds from props on mount only (Follow different traders in
              // one session must not reuse stale input).
              key={initialWallet ?? initialNftContract ?? "no-prefill"}
              chrome="bare"
              pairs={pairs}
              poolsLoading={poolsLoading}
              poolsError={poolsError}
              prefillPoolName={poolName}
              address={address}
              signMessage={signMessage}
              connectCancelledAt={connectCancelledAt}
              onCreated={() => setCreatedCount((n) => n + 1)}
              onRequestConnect={() => setWalletModalOpen(true)}
              initialKind={initialKind}
              initialWallet={initialWallet}
              initialNftContract={initialNftContract}
              initialNftName={initialNftName}
            />
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
            {createdCount > 0 ? (
              <p className="font-mono text-[11px] leading-snug text-success">
                {createdCount === 1
                  ? "Alert created — it fires server-side, browser closed or not."
                  : `${createdCount} alerts created this session.`}
              </p>
            ) : (
              <span aria-hidden />
            )}
            <Link
              href="/notifications"
              className="shrink-0 text-[11px] text-muted-foreground underline underline-offset-2 transition-colors duration-150 hover:text-foreground"
            >
              Alerts Center
            </Link>
          </div>
        </DialogContent>
      </Dialog>

      <WalletConnectModal
        open={walletModalOpen}
        onClose={() => {
          setWalletModalOpen(false);
          // The modal closes itself on a successful connect, so a close with no
          // wallet is a cancel (same contract as the Alerts Center).
          if (!address) setConnectCancelledAt(Date.now());
        }}
      />
    </>
  );
}
