/**
 * State for a profile's "Send message" action, derived purely from the viewer's
 * wallet — the button deliberately ignores friend state, because routing (normal
 * thread vs. message request) is decided on the recipient's side by the server.
 */
export type SendMessageButtonState = "not-connected" | "self" | "ready";

/**
 * Case-insensitive: wallets report checksummed addresses while profile/store
 * rows may carry lowercased ones, and the two routinely meet here.
 */
export function deriveSendMessageState(
  viewerAddress: string | null | undefined,
  profileAddress: string,
): SendMessageButtonState {
  if (!viewerAddress) return "not-connected";
  if (viewerAddress.toLowerCase() === profileAddress.toLowerCase()) return "self";
  return "ready";
}
