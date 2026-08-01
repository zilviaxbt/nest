import { NextRequest } from "next/server";

import { requireWalletSession } from "@/app/api/_lib/session";
import { apiError } from "@/lib/api-error";
import { listDmThreadRecordsFor } from "@/lib/chat/dm-request-store";
import {
  partitionDmThreadsForViewer,
  type DmRequestSummary,
  type DmThreadsResponse,
  type DmThreadSummary,
} from "@/lib/chat/dm-requests";
import { listChatMessages } from "@/lib/chat/store";
import { enforceRateLimit } from "@/lib/http/enforce-rate-limit";
import { dmPeerAddress } from "@/lib/social/dm";

/**
 * A wallet's DM threads with acceptance state — readable only by that wallet.
 *
 * `requests` are pending threads addressed to the viewer (quarantined until
 * accepted), with a last-message preview. `threads` are the viewer's normal
 * DM threads beyond the friends list: accepted either way, plus everything the
 * viewer initiated — deliberately status-free, so a sender can never tell
 * pending from declined from accepted (no read-receipt-style leakage).
 */
/** Newest request summaries served per call — bounds the per-request message fan-out. */
const MAX_REQUEST_SUMMARIES = 50;

export async function GET(request: NextRequest) {
  try {
    const limited = await enforceRateLimit(request, "dm-threads-read", 240);
    if (limited) return limited;

    const session = await requireWalletSession(request);
    if (!session.ok) return session.response;

    const { requests, threads } = partitionDmThreadsForViewer(
      session.address,
      listDmThreadRecordsFor(session.address),
    );

    // Bound the fan-out: each summary costs a message read, and the store's
    // per-recipient cap is intentionally larger than any sane inbox. Newest
    // first — the requests a human will actually triage.
    const newest = [...requests]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_REQUEST_SUMMARIES);

    const requestSummaries: DmRequestSummary[] = (
      await Promise.all(
        newest.map(async (record) => {
          const [last] = await listChatMessages(record.roomId, 1);
          return {
            roomId: record.roomId,
            peerAddress: dmPeerAddress(record.roomId, session.address) ?? record.initiatorAddress,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
            lastMessage: last ? { body: last.body, createdAt: last.createdAt } : null,
          };
        }),
      )
    )
      // A pending record whose room has no message yet is a half-committed send
      // (the record commits before the append; the append failed) — showing an
      // empty-preview request would be noise. The next successful send fills it.
      .filter((r) => r.lastMessage !== null);

    const threadSummaries: DmThreadSummary[] = threads
      .map((record) => ({
        roomId: record.roomId,
        peerAddress: dmPeerAddress(record.roomId, session.address),
      }))
      .filter((t): t is DmThreadSummary => t.peerAddress !== null);

    const response: DmThreadsResponse = {
      requests: requestSummaries,
      threads: threadSummaries,
    };
    return Response.json(response, { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("GET /api/chat/dm/threads", e);
    return apiError(e, e instanceof Error && /invalid/i.test(e.message) ? 400 : 500);
  }
}
