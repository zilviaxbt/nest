import type { FriendsStatusResponse } from "./types";

/**
 * Relationship between a connected viewer and a claimed profile, derived
 * purely from the viewer's /api/friends status payload — no extra endpoint.
 */
export type ProfileFriendState =
  | { kind: "self" }
  | { kind: "friends" }
  | { kind: "request-sent" }
  | { kind: "request-received"; requestId: string }
  | { kind: "none" };

/**
 * Derive the viewer↔profile friend state from the friends status payload.
 *
 * All address comparisons are case-insensitive: wallets report checksummed
 * addresses while profile/store rows may carry lowercased ones, and the two
 * routinely meet here.
 *
 * `status` is null for a viewer without an authorized session (the friends
 * read is session-gated) — that resolves to "none", i.e. the default
 * "Add friend" action, whose first mutation mints the session.
 * "self" is pure address equality, so it wins even without status data.
 */
export function deriveProfileFriendState(
  viewerAddress: string,
  profileAddress: string,
  status: FriendsStatusResponse | null | undefined,
): ProfileFriendState {
  const viewer = viewerAddress.toLowerCase();
  const profile = profileAddress.toLowerCase();
  if (viewer === profile) return { kind: "self" };
  if (!status) return { kind: "none" };

  if (status.friends.some((f) => f.address.toLowerCase() === profile)) {
    return { kind: "friends" };
  }

  // The store only returns pending requests, but the check is repeated here so
  // a future payload change cannot silently surface stale accepted/declined rows.
  const incoming = status.incomingRequests.find(
    (r) => r.status === "pending" && r.fromAddress.toLowerCase() === profile,
  );
  if (incoming) return { kind: "request-received", requestId: incoming.id };

  const outgoing = status.outgoingRequests.some(
    (r) => r.status === "pending" && r.toAddress.toLowerCase() === profile,
  );
  if (outgoing) return { kind: "request-sent" };

  return { kind: "none" };
}
