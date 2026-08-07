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
        // Button grammar: primary = masthead-level CTA (h-9), ghost = the
        // sm secondary voice for panel toolbars (h-8).
        "inline-flex items-center gap-1.5 rounded transition-colors duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        variant === "primary"
          ? "h-9 border border-btn/50 bg-transparent px-4 text-[13px] font-semibold text-btn-ink hover:border-primary hover:bg-primary/10 hover:text-primary"
          : "h-8 border border-border bg-secondary/50 px-3 text-[12px] font-medium text-foreground hover:bg-secondary",
        className,
      )}
    >
      <MagnifyingGlassIcon className="h-4 w-4" />
      {label ?? (mode === "token" ? "Investigate token in Nest Maps" : "Investigate in Nest Maps")}
    </Link>
  );
}
