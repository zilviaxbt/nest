/** URL for a wallet's Nest Maps investigation view. */
export function nestWalletHref(
  wallet: string,
  opts?: { pair?: string; token?: string; mode?: "wallet" | "token" },
): string {
  const params = new URLSearchParams();
  params.set("address", wallet);
  if (opts?.pair) params.set("pair", opts.pair);
  if (opts?.token) params.set("token", opts.token);
  if (opts?.mode) params.set("mode", opts.mode);
  return `/nestmaps?${params.toString()}`;
}
