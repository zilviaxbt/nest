import { describe, expect, it } from "vitest";

import {
  mergeDmPeers,
  partitionDmThreadsForViewer,
  planDmSend,
  ridesDmRequestBucket,
  type DmThreadStateRecord,
} from "./dm-requests";

const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";
const C = "0x00000000000000000000000000000000000000cc";

function record(overrides: Partial<DmThreadStateRecord> = {}): DmThreadStateRecord {
  return {
    roomId: `dm:${A}:${B}`,
    initiatorAddress: A,
    recipientAddress: B,
    status: "pending",
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

describe("planDmSend", () => {
  it("friends with no record just deliver — no record is ever needed", () => {
    expect(
      planDmSend({ senderAddress: A, friends: true, record: null, recipientHasPosted: false }),
    ).toEqual({ kind: "allow" });
  });

  it("friendship normalizes a stale pending or declined record", () => {
    expect(
      planDmSend({ senderAddress: A, friends: true, record: record(), recipientHasPosted: false }),
    ).toEqual({ kind: "normalize" });
    expect(
      planDmSend({
        senderAddress: A,
        friends: true,
        record: record({ status: "declined" }),
        recipientHasPosted: false,
      }),
    ).toEqual({ kind: "normalize" });
  });

  it("an accepted record is permanent — allows even after unfriending", () => {
    expect(
      planDmSend({
        senderAddress: A,
        friends: false,
        record: record({ status: "accepted" }),
        recipientHasPosted: false,
      }),
    ).toEqual({ kind: "allow" });
  });

  it("the initiator may keep posting into their own pending request", () => {
    expect(
      planDmSend({ senderAddress: A, friends: false, record: record(), recipientHasPosted: false }),
    ).toEqual({ kind: "allow" });
  });

  it("the recipient sending into a pending or declined thread IS the acceptance", () => {
    expect(
      planDmSend({ senderAddress: B, friends: false, record: record(), recipientHasPosted: false }),
    ).toEqual({ kind: "normalize" });
    expect(
      planDmSend({
        senderAddress: B,
        friends: false,
        record: record({ status: "declined" }),
        recipientHasPosted: false,
      }),
    ).toEqual({ kind: "normalize" });
  });

  it("a declined thread refuses the initiator's sends", () => {
    expect(
      planDmSend({
        senderAddress: A,
        friends: false,
        record: record({ status: "declined" }),
        recipientHasPosted: false,
      }),
    ).toEqual({ kind: "reject" });
  });

  it("initiator match is case-insensitive (checksummed wallet vs stored row)", () => {
    expect(
      planDmSend({
        senderAddress: A.toUpperCase().replace("0X", "0x"),
        friends: false,
        record: record({ status: "declined" }),
        recipientHasPosted: false,
      }),
    ).toEqual({ kind: "reject" });
  });

  it("record-less non-friend sends: bidirectional history counts as accepted (migration)", () => {
    expect(
      planDmSend({ senderAddress: A, friends: false, record: null, recipientHasPosted: true }),
    ).toEqual({ kind: "create-accepted" });
  });

  it("record-less non-friend sends with a silent recipient open a pending request", () => {
    expect(
      planDmSend({ senderAddress: A, friends: false, record: null, recipientHasPosted: false }),
    ).toEqual({ kind: "create-request" });
  });
});

describe("ridesDmRequestBucket", () => {
  it("friends never ride the request bucket", () => {
    expect(ridesDmRequestBucket({ senderAddress: A, friends: true, record: null })).toBe(false);
    expect(ridesDmRequestBucket({ senderAddress: A, friends: true, record: record() })).toBe(false);
  });

  it("record-less non-friend sends do (conservative: includes the one migration send)", () => {
    expect(ridesDmRequestBucket({ senderAddress: A, friends: false, record: null })).toBe(true);
  });

  it("accepted threads use the normal bucket", () => {
    expect(
      ridesDmRequestBucket({ senderAddress: A, friends: false, record: record({ status: "accepted" }) }),
    ).toBe(false);
  });

  it("the initiator pays the tighter price while pending or declined; the recipient never does", () => {
    expect(ridesDmRequestBucket({ senderAddress: A, friends: false, record: record() })).toBe(true);
    expect(
      ridesDmRequestBucket({ senderAddress: A, friends: false, record: record({ status: "declined" }) }),
    ).toBe(true);
    expect(ridesDmRequestBucket({ senderAddress: B, friends: false, record: record() })).toBe(false);
  });
});

describe("partitionDmThreadsForViewer", () => {
  it("pending threads addressed to the viewer are requests; ones they sent are normal threads", () => {
    const incoming = record();
    const outgoing = record({ roomId: `dm:${A}:${C}`, initiatorAddress: B, recipientAddress: C });
    const { requests, threads } = partitionDmThreadsForViewer(B, [incoming, outgoing]);
    expect(requests).toEqual([incoming]);
    expect(threads).toEqual([outgoing]);
  });

  it("declined threads are hidden for the recipient but stay normal for the sender (no signal)", () => {
    const declined = record({ status: "declined" });
    expect(partitionDmThreadsForViewer(B, [declined])).toEqual({ requests: [], threads: [] });
    expect(partitionDmThreadsForViewer(A, [declined])).toEqual({
      requests: [],
      threads: [declined],
    });
  });

  it("accepted threads are normal for both sides", () => {
    const accepted = record({ status: "accepted" });
    expect(partitionDmThreadsForViewer(A, [accepted]).threads).toEqual([accepted]);
    expect(partitionDmThreadsForViewer(B, [accepted]).threads).toEqual([accepted]);
  });

  it("ignores records the viewer is not part of and compares case-insensitively", () => {
    const foreign = record({ initiatorAddress: A, recipientAddress: C });
    const mine = record({ status: "accepted" });
    const upper = B.toUpperCase().replace("0X", "0x");
    const { requests, threads } = partitionDmThreadsForViewer(upper, [foreign, mine]);
    expect(requests).toEqual([]);
    expect(threads).toEqual([mine]);
  });

  it("sorts newest-updated first", () => {
    const older = record({ roomId: `dm:${A}:${B}`, updatedAt: 100 });
    const newer = record({
      roomId: `dm:${B}:${C}`,
      initiatorAddress: C,
      recipientAddress: B,
      updatedAt: 200,
    });
    const { requests } = partitionDmThreadsForViewer(B, [older, newer]);
    expect(requests).toEqual([newer, older]);
  });
});

describe("mergeDmPeers", () => {
  it("dedupes case-insensitively, keeps the first casing, friends first", () => {
    expect(mergeDmPeers([A, B], [B.toUpperCase().replace("0X", "0x"), C])).toEqual([A, B, C]);
  });

  it("handles empty inputs", () => {
    expect(mergeDmPeers([], [])).toEqual([]);
    expect(mergeDmPeers([], [C])).toEqual([C]);
  });
});
