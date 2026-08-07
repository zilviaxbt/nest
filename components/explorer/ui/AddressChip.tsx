import Link from "next/link";
import { cn } from "@/lib/utils";
import { shortenAddress } from "@/lib/explorer/format";
import { CopyAckButton } from "@/components/intel/CopyAckButton";
import { TokenSymbolMenu } from "./TokenSymbolMenu";

export interface AddressChipProps {
  address: string | null | undefined;
  /** Display name / label to show instead of the raw hex. */
  name?: string | null;
  /** Route type — determines the explorer link target. */
  kind?: "address" | "token" | "contract" | "pool";
  size?: number;
  showCopy?: boolean;
  className?: string;
  /** Render without a link (e.g. for the current page's own address). */
  noLink?: boolean;
}

/**
 * Address chip: mono middle-ellipsis address (or sans label) + copy-ack +
 * link. Typography law (docs/AURORA.md): addresses/hashes are always mono
 * with middle-ellipsis; names are Nest's sans voice. Font size inherits from
 * context so table cells (var(--table-fs)) and detail rows share one chip.
 */
export function AddressChip({
  address,
  name,
  kind = "address",
  size = 4,
  showCopy = true,
  className,
  noLink = false,
}: AddressChipProps) {
  if (!address) return <span className="text-muted-foreground/50">—</span>;

  const display = name || shortenAddress(address, size);

  // Tokens get a menu (View info / View chart) so users can pick a destination
  // while still supporting right-click → open in new tab via real <a> tags.
  if (kind === "token" && !noLink) {
    return (
      <span className={cn("inline-flex items-center gap-1 text-foreground", className)}>
        <TokenSymbolMenu address={address} symbol={display} mono={!name} />
        {showCopy && <CopyAckButton variant="quiet" value={address} label="Copy address" />}
      </span>
    );
  }

  const href = `/explorer/${kind}/${address}`;

  const inner = (
    <span className={cn("font-mono text-foreground transition-colors hover:text-primary", name && "font-sans")}>
      {display}
    </span>
  );

  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      {noLink ? inner : <Link href={href} title={address} className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{inner}</Link>}
      {showCopy && <CopyAckButton variant="quiet" value={address} label="Copy address" />}
    </span>
  );
}
