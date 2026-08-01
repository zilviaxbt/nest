import { describe, expect, it } from "vitest";

import { deriveProfileFriendState } from "@/lib/social/friend-state";
import type { FriendRequest, FriendsStatusResponse } from "@/lib/social/types";

const VIEWER = "0xAbCd000000000000000000000000000000000001";
const PROFILE = "0xDeF0000000000000000000000000000000000002";
const OTHER = "0x9999000000000000000000000000000000000003";

function request(overrides: Partial<FriendRequest>): FriendRequest {
  return {
    id: "req-1",
    fromAddress: OTHER,
    toAddress: VIEWER,
    createdAt: 1_000,
    status: "pending",
    ...overrides,
  };
}

function statusWith(overrides: Partial<FriendsStatusResponse> = {}): FriendsStatusResponse {
  return {
    settings: { address: VIEWER, messagePrivacy: "everyone", updatedAt: 1_000 },
    friends: [],
    incomingRequests: [],
    outgoingRequests: [],
    ...overrides,
  };
}

describe("deriveProfileFriendState", () => {
  it("returns self when viewer and profile are the same address", () => {
    expect(deriveProfileFriendState(VIEWER, VIEWER, statusWith())).toEqual({ kind: "self" });
  });

  it("matches self case-insensitively (checksummed vs lowercased)", () => {
    expect(deriveProfileFriendState(VIEWER, VIEWER.toLowerCase(), null)).toEqual({ kind: "self" });
    expect(deriveProfileFriendState(VIEWER.toLowerCase(), VIEWER, null)).toEqual({ kind: "self" });
  });

  it("returns none when status has not loaded (no session yet)", () => {
    expect(deriveProfileFriendState(VIEWER, PROFILE, null)).toEqual({ kind: "none" });
    expect(deriveProfileFriendState(VIEWER, PROFILE, undefined)).toEqual({ kind: "none" });
  });

  it("returns friends when the profile is in the friends list, case-insensitively", () => {
    const status = statusWith({ friends: [{ address: PROFILE.toLowerCase(), friendsSince: 1_000 }] });
    expect(deriveProfileFriendState(VIEWER, PROFILE, status)).toEqual({ kind: "friends" });
  });

  it("returns request-sent for a pending outgoing request to the profile", () => {
    const status = statusWith({
      outgoingRequests: [request({ fromAddress: VIEWER, toAddress: PROFILE.toLowerCase() })],
    });
    expect(deriveProfileFriendState(VIEWER, PROFILE, status)).toEqual({ kind: "request-sent" });
  });

  it("returns request-received with the request id for a pending incoming request", () => {
    const status = statusWith({
      incomingRequests: [request({ id: "req-42", fromAddress: PROFILE, toAddress: VIEWER })],
    });
    expect(deriveProfileFriendState(VIEWER, PROFILE.toLowerCase(), status)).toEqual({
      kind: "request-received",
      requestId: "req-42",
    });
  });

  it("ignores requests involving other addresses", () => {
    const status = statusWith({
      incomingRequests: [request({ fromAddress: OTHER })],
      outgoingRequests: [request({ id: "req-2", fromAddress: VIEWER, toAddress: OTHER })],
    });
    expect(deriveProfileFriendState(VIEWER, PROFILE, status)).toEqual({ kind: "none" });
  });

  it("ignores non-pending request rows", () => {
    const status = statusWith({
      incomingRequests: [request({ fromAddress: PROFILE, status: "declined" })],
      outgoingRequests: [
        request({ id: "req-2", fromAddress: VIEWER, toAddress: PROFILE, status: "accepted" }),
      ],
    });
    expect(deriveProfileFriendState(VIEWER, PROFILE, status)).toEqual({ kind: "none" });
  });

  it("prefers friends over a stale pending request to the same address", () => {
    const status = statusWith({
      friends: [{ address: PROFILE, friendsSince: 1_000 }],
      outgoingRequests: [request({ fromAddress: VIEWER, toAddress: PROFILE })],
    });
    expect(deriveProfileFriendState(VIEWER, PROFILE, status)).toEqual({ kind: "friends" });
  });
});
