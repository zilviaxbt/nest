import { describe, expect, it } from "vitest";
import { ipfsPathOf, proxiedImageUrl, validIpfsPath } from "./img-proxy";

const CID = "bafkreifyjim5p5ojyekkvrdhsab5uagx6epq4fxkui75m7srhucdrakxe4";
const CID_V0 = "Qmb8rr5dz47bBRWq3QfPtnonnzYu6Bn7hJpqBCqg8jj9gs";

describe("proxiedImageUrl", () => {
  it("re-homes the gateway URLs actually stored in our DB", () => {
    // The three shapes found at diagnosis time (cashcat/pons/hmm).
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}`)).toBe(`/api/ipfs/${CID}`);
    expect(proxiedImageUrl(`https://gateway.pinata.cloud/ipfs/${CID_V0}`)).toBe(
      `/api/ipfs/${CID_V0}`,
    );
    expect(proxiedImageUrl(`ipfs://${CID}`)).toBe(`/api/ipfs/${CID}`);
    expect(proxiedImageUrl(`ipfs://ipfs/${CID}`)).toBe(`/api/ipfs/${CID}`);
  });

  it("keeps subpaths and strips gateway query params", () => {
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}/logo.png`)).toBe(
      `/api/ipfs/${CID}/logo.png`,
    );
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}?filename=x.png`)).toBe(
      `/api/ipfs/${CID}`,
    );
  });

  it("passes non-IPFS URLs (and null) through untouched", () => {
    const cdn = "https://cdn.dexscreener.com/cms/images/abc?width=800";
    expect(proxiedImageUrl(cdn)).toBe(cdn);
    expect(proxiedImageUrl(null)).toBeNull();
    expect(proxiedImageUrl(undefined)).toBeUndefined();
    expect(proxiedImageUrl("")).toBe("");
  });

  it("refuses traversal and junk paths", () => {
    expect(ipfsPathOf("https://ipfs.io/ipfs/../../etc/passwd")).toBeNull();
    expect(ipfsPathOf("https://ipfs.io/ipfs/short")).toBeNull();
    expect(ipfsPathOf("https://evil.example.com/ipfs/" + CID)).toBeNull();
  });

  it("refuses dot segments after the CID too, where the old check let them through", () => {
    // fetch normalizes <cid>/../../ipns/<name> to /ipns/<name> on the gateway:
    // mutable content cached as immutable under a key that looks like a CID.
    expect(ipfsPathOf(`https://ipfs.io/ipfs/${CID}/../x`)).toBeNull();
    expect(ipfsPathOf(`ipfs://${CID}/../../ipns/example/logo.png`)).toBeNull();
    expect(ipfsPathOf(`ipfs://${CID}/./logo.png`)).toBeNull();
    // Left as it is rather than rewritten onto /api/ipfs.
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}/../x`)).toBe(`https://ipfs.io/ipfs/${CID}/../x`);
  });
});

describe("validIpfsPath", () => {
  it("accepts a CID with ordinary file segments, dots inside names included", () => {
    expect(validIpfsPath(CID)).toBe(true);
    expect(validIpfsPath(`${CID}/logo.v2.png`)).toBe(true);
    expect(validIpfsPath(`${CID}/..hidden`)).toBe(true);
  });

  it("refuses dot segments anywhere and paths over 1024 characters", () => {
    expect(validIpfsPath(`${CID}/..`)).toBe(false);
    expect(validIpfsPath(`${CID}/./x`)).toBe(false);
    expect(validIpfsPath(`${CID}/a/../b`)).toBe(false);
    expect(validIpfsPath(`${CID}/${"a".repeat(1024 - CID.length - 1)}`)).toBe(true);
    expect(validIpfsPath(`${CID}/${"a".repeat(1024 - CID.length)}`)).toBe(false);
  });
});
