/**
 * DM message-request derivations — pure and client-safe.
 *
 * Message requests RELAX the friends-only default one notch: a non-friend may
 * send, but the thread is quarantined for the RECIPIENT until accepted. An
 * explicit `friends_only` privacy setting still wins (enforced upstream by
 * `canPostToDmRoom` — nothing here weakens it). The sender always sees a normal
 * thread; pending/declined are recipient-side states and must never be
 * distinguishable from the sender's side.
 *
 * Persistence lives in lib/chat/dm-request-store.ts (server-only). This module
 * holds the decision logic so it can be unit-tested and shared with the client.
 */

export type DmThreadAcceptance = "pending" | "accepted" | "declined";

export interface DmThreadStateRecord {
  /** Normalized DM room id (lib/social/dm — lowercased, order-independent). */
  roomId: string;
  /** Wallet that opened the thread (the request sender). */
  initiatorAddress: string;
  /** Wallet the request is addressed to — the side that accepts/declines. */
  recipientAddress: string;
  status: DmThreadAcceptance;
  createdAt: number;
  updatedAt: number;
}

/** A sender may have at most this many UNANSWERED pending requests in total. */
export const MAX_UNANSWERED_DM_REQUESTS = 5;

/** What a DM send does to the thread's acceptance state. */
export type DmSendPlan =
  /** Deliver; no state change. */
  | { kind: "allow" }
  /** Deliver and flip the existing record to accepted (permanent). */
  | { kind: "normalize" }
  /** Deliver and record the thread as accepted — pre-feature bidirectional history. */
  | { kind: "create-accepted" }
  /** Deliver quarantined: record a new pending request from the sender. */
  | { kind: "create-request" }
  /** Refuse: the recipient declined this sender and has not re-initiated. */
  | { kind: "reject" };

/**
 * Decide what sending a DM does, given the thread record (if any), the live
 * friendship, and whether the recipient has ever posted in this room.
 *
 * Rules, in order:
 * - An accepted record is permanent — accepted threads never regress, even if
 *   the pair later unfriends.
 * - Friends' threads are never pending: friendship normalizes any stale
 *   pending/declined record and friends need no record at all.
 * - The recipient sending into a pending or declined thread IS the acceptance
 *   ("until the recipient initiates") — normalize.
 * - The initiator may keep posting into their own pending request, but a
 *   declined thread refuses their sends (the caller maps this to the same
 *   generic rejection as a privacy denial — no decline-specific signal).
 * - No record + bidirectional history = a conversation that predates this
 *   feature; it counts as accepted, so nobody's active thread moves to requests.
 * - Otherwise this send opens a new pending request (caller enforces the
 *   unanswered-request cap).
 */
export function planDmSend(input: {
  senderAddress: string;
  /** Live friendship between the two participants. */
  friends: boolean;
  record: Pick<DmThreadStateRecord, "status" | "initiatorAddress"> | null;
  /** Only consulted when there is no record: has the recipient ever posted? */
  recipientHasPosted: boolean;
}): DmSendPlan {
  const { record, friends } = input;
  if (record) {
    if (record.status === "accepted") return { kind: "allow" };
    if (friends) return { kind: "normalize" };
    const senderIsInitiator =
      record.initiatorAddress.toLowerCase() === input.senderAddress.toLowerCase();
    if (!senderIsInitiator) return { kind: "normalize" };
    return record.status === "pending" ? { kind: "allow" } : { kind: "reject" };
  }
  if (friends) return { kind: "allow" };
  return input.recipientHasPosted ? { kind: "create-accepted" } : { kind: "create-request" };
}

/**
 * True when a send should consume the tighter message-request rate bucket
 * instead of the normal DM one: the sender is talking into a thread that the
 * recipient has not (yet) accepted. The record-less case is deliberately
 * conservative — a migration send (pre-feature history) pays the tighter price
 * exactly once, before its accepted record exists.
 */
export function ridesDmRequestBucket(input: {
  senderAddress: string;
  friends: boolean;
  record: Pick<DmThreadStateRecord, "status" | "initiatorAddress"> | null;
}): boolean {
  if (input.friends) return false;
  if (!input.record) return true;
  if (input.record.status === "accepted") return false;
  return input.record.initiatorAddress.toLowerCase() === input.senderAddress.toLowerCase();
}

/**
 * Split a viewer's thread records into quarantined requests and normal threads.
 *
 * - requests: pending threads addressed TO the viewer.
 * - threads: accepted threads (either side), plus every thread the viewer
 *   initiated regardless of status — the sender sees a normal thread whether
 *   the recipient has accepted, ignored or declined it (one-sided quarantine,
 *   no read-receipt-style leakage).
 * - declined threads addressed to the viewer appear nowhere (hidden).
 */
export function partitionDmThreadsForViewer(
  viewerAddress: string,
  records: DmThreadStateRecord[],
): { requests: DmThreadStateRecord[]; threads: DmThreadStateRecord[] } {
  const viewer = viewerAddress.toLowerCase();
  const requests: DmThreadStateRecord[] = [];
  const threads: DmThreadStateRecord[] = [];
  for (const record of records) {
    const isInitiator = record.initiatorAddress.toLowerCase() === viewer;
    const isRecipient = record.recipientAddress.toLowerCase() === viewer;
    if (!isInitiator && !isRecipient) continue;
    if (record.status === "accepted" || isInitiator) {
      threads.push(record);
    } else if (record.status === "pending") {
      requests.push(record);
    }
    // declined + viewer is recipient: hidden.
  }
  const newestFirst = (a: DmThreadStateRecord, b: DmThreadStateRecord) =>
    b.updatedAt - a.updatedAt;
  return { requests: requests.sort(newestFirst), threads: threads.sort(newestFirst) };
}

/**
 * Merge the friends list with accepted/outgoing thread peers for the DM picker:
 * case-insensitive dedupe, first occurrence keeps its casing, friends first.
 */
export function mergeDmPeers(friendAddresses: string[], threadPeers: string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const address of [...friendAddresses, ...threadPeers]) {
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(address);
  }
  return merged;
}

/** Wire format of GET /api/chat/dm/threads. */
export interface DmRequestSummary {
  roomId: string;
  peerAddress: string;
  createdAt: number;
  updatedAt: number;
  lastMessage: { body: string; createdAt: number } | null;
}

export interface DmThreadSummary {
  roomId: string;
  /** Deliberately status-free: the listing must not leak pending/declined. */
  peerAddress: string;
}

export interface DmThreadsResponse {
  requests: DmRequestSummary[];
  threads: DmThreadSummary[];
}
