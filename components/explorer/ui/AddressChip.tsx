import Link from "next/link";
import { cn } from "@/lib/utils";
import { shortenAddress } from "@/lib/explorer/format";
import { CopyButton } from "./CopyButton";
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

  // Tokens get a menu (View info / View chart) so users can pick a destination
  // while still supporting right-click → open in new tab via real <a> tags.
  if (kind === "token" && !noLink) {
    return (
      <span className={cn("inline-flex items-center gap-1 text-foreground", className)}>
        <TokenSymbolMenu address={address} symbol={display} />
        {showCopy && <CopyButton value={address} label="Copy address" />}
      </span>
    );
  }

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
