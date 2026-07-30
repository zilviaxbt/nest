import Link from "next/link";
import { cn } from "@/lib/utils";
import { shortenAddress } from "@/lib/explorer/format";
import { CopyButton } from "./CopyButton";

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

/** Address chip: monospace short address (or label) + copy control + link. */
export function AddressChip({
  address,
  name,
  kind = "address",
  size = 4,
  showCopy = true,
  className,
  noLink = false,
}: AddressChipProps) {
  if (!address) return <span className="text-muted-foreground">—</span>;

  const display = name || shortenAddress(address, size);
  const href = `/explorer/${kind}/${address}`;

  const inner = (
    <span className={cn("font-mono text-sm text-foreground transition-colors hover:text-primary", name && "font-sans")}>
      {display}
    </span>
  );

  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      {noLink ? inner : <Link href={href} title={address}>{inner}</Link>}
      {showCopy && <CopyButton value={address} label="Copy address" />}
    </span>
  );
}
