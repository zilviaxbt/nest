import Link from "next/link";
import { cn } from "@/lib/utils";
import { explorerFlags } from "@/lib/explorer/flags";

export interface OpenInNestMapsButtonProps {
  address: string;
  mode?: "wallet" | "token";
  label?: string;
  className?: string;
  variant?: "primary" | "ghost";
}

/** Classic magnifying glass with a longer handle than Lucide's Search. */
function MagnifyingGlassIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <circle cx="10" cy="10" r="6.5" />
      <path d="M15 15l6.5 6.5" />
    </svg>
  );
}

/**
 * Deep-links into the full Nest Maps investigation view, seeding it with the
 * same address + mode so the graph the user sees in Explorer opens 1:1 in Maps.
 */
export function OpenInNestMapsButton({
  address,
  mode = "wallet",
  label,
  className,
  variant = "primary",
}: OpenInNestMapsButtonProps) {
  if (!explorerFlags.graph) return null;

  const params = new URLSearchParams();
  if (mode === "token") {
    params.set("token", address);
    params.set("mode", "token");
  } else {
    params.set("address", address);
    params.set("mode", "wallet");
  }

  return (
    <Link
      href={`/nestmaps?${params.toString()}`}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
        variant === "primary"
          ? "bg-primary text-primary-foreground hover:bg-primary/90"
          : "border border-border text-foreground hover:bg-accent",
        className,
      )}
    >
      <MagnifyingGlassIcon className="h-4 w-4" />
      {label ?? (mode === "token" ? "Investigate token in Nest Maps" : "Investigate in Nest Maps")}
    </Link>
  );
}
