import { env } from "@/lib/env";

function boolFlag(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

/** Public, UX-only explorer feature flags. Backend enforces all real security. */
export const explorerFlags = {
  enabled: boolFlag(env.NEXT_PUBLIC_EXPLORER_ENABLED, true),
  liveActivity: boolFlag(env.NEXT_PUBLIC_EXPLORER_LIVE_ACTIVITY_ENABLED, true),
  graph: boolFlag(env.NEXT_PUBLIC_EXPLORER_GRAPH_ENABLED, true),
  chainId: env.NEXT_PUBLIC_EXPLORER_CHAIN_ID ?? 4663,
} as const;
